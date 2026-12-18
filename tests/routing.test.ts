import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { childEnv, locatePi, PiCliLlm, withoutNodeWarnings } from "../src/adapters/llm.ts";
import { BudgetExceededError, CallBudget, type Clock, RateLimitedLlm, RateLimiter, RateLimitWaitError } from "../src/adapters/ratelimit.ts";
import { AllModelsCoolingError, AuthFailedError, classifyFailure, RoutedLlm } from "../src/adapters/router.ts";
import { withRetry } from "../src/harness/state.ts";
import { runBrainstorm } from "../src/harness/runner.ts";
import type { ChatPrompt, LlmClient, LlmEvent, LlmOptions } from "../src/harness/types.ts";
import { mockDeps, ROOT } from "./helpers.ts";

/** sleep で時刻が進むだけの時計。 */
function fakeClock(): Clock & { t: number; slept: number[] } {
  const c = {
    t: 0,
    slept: [] as number[],
    now: () => c.t,
    sleep: async (ms: number) => {
      c.slept.push(ms);
      c.t += ms;
    },
  };
  return c;
}

const PROMPT: ChatPrompt = { system: "", user: "x" };
const OPTS: LlmOptions = { temperature: 0.5, maxTokens: 100 };
const COOLDOWN = { rate_limited: 60_000, exhausted: 3_600_000, unavailable: 3_600_000, transient: 15_000 };

function scripted(failures: Record<string, string[]>): LlmClient & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    complete: async (model) => {
      calls.push(model);
      const next = failures[model]?.shift();
      if (next) throw new Error(next);
      return `ok:${model}`;
    },
  };
}

test("rate limiter waits for the window when rpm is used up, and refuses waits longer than max_wait", async () => {
  const clock = fakeClock();
  const limiter = new RateLimiter({ default: { rpm: 2, concurrency: 5 } }, 60_000, clock);
  for (let i = 0; i < 2; i++) (await limiter.acquire("p"))();
  clock.t = 10_000;
  (await limiter.acquire("p"))();
  assert.deepEqual(clock.slept, [50_000], "third call waits until the first start leaves the 60 s window");

  const strict = new RateLimiter({ default: { rpm: 1, concurrency: 5 } }, 5_000, fakeClock());
  (await strict.acquire("p"))();
  await assert.rejects(strict.acquire("p"), RateLimitWaitError);
  (await strict.acquire("other"))(); // provider ごとに別の枠
});

test("rate limiter never runs more than `concurrency` calls at once", async () => {
  const limiter = new RateLimiter({ default: { rpm: 1000, concurrency: 2 } }, 0, fakeClock());
  let active = 0;
  let peak = 0;
  const inner: LlmClient = {
    complete: async () => {
      peak = Math.max(peak, ++active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return "ok";
    },
  };
  const llm = new RateLimitedLlm(inner, limiter, new CallBudget(null));
  await Promise.all(Array.from({ length: 7 }, () => llm.complete("p/m", PROMPT, OPTS)));
  assert.equal(peak, 2);
});

test("the call budget stops calls once used up", async () => {
  const budget = new CallBudget(2);
  const llm = new RateLimitedLlm({ complete: async () => "ok" }, null, budget);
  await llm.complete("m", PROMPT, OPTS);
  await llm.complete("m", PROMPT, OPTS);
  await assert.rejects(llm.complete("m", PROMPT, OPTS), BudgetExceededError);
  assert.equal(budget.used, 2);
  assert.ok(budget.exhausted);
});

test("failures are classified by kind; unknown failures are not switchable", () => {
  assert.equal(classifyFailure(new Error("pi m exited 1: 429 Too Many Requests")), "rate_limited");
  assert.equal(classifyFailure(new Error("402 Insufficient credits")), "exhausted");
  assert.equal(classifyFailure(new Error("model not found in pi registry: x/y")), "unavailable");
  assert.equal(classifyFailure(new Error("upstream 503 overloaded")), "transient");
  assert.equal(classifyFailure(new RateLimitWaitError("openrouter", 30_000)), "rate_limited");
  assert.equal(classifyFailure(new Error("invalid JSON in prompt")), null);
  assert.equal(classifyFailure(new BudgetExceededError("call budget exhausted (3 calls)")), null);
});

test("router switches to a fallback on 402/429, skips cooling models, and returns after the cooldown", async () => {
  let now = 0;
  const inner = scripted({ a: ["402 insufficient credits"], b: ["429 rate limit, retry-after 5"] });
  const router = new RoutedLlm(inner, { fallbacks: ["b", "c"], cooldownMs: COOLDOWN, now: () => now });
  const events: LlmEvent[] = [];
  const opts = { ...OPTS, onEvent: (e: LlmEvent) => events.push(e) };

  assert.equal(await router.complete("a", PROMPT, opts), "ok:c");
  assert.deepEqual(inner.calls, ["a", "b", "c"]);
  assert.deepEqual(events.map((e) => (e.kind === "failed" ? `${e.model}:${e.failure}:${e.cooldownMs}` : `served:${e.model}`)), [
    "a:exhausted:3600000",
    "b:rate_limited:5000",
    "served:c",
  ]);

  inner.calls.length = 0;
  assert.equal(await router.complete("a", PROMPT, OPTS), "ok:c", "a and b are still cooling");
  assert.deepEqual(inner.calls, ["c"]);

  now = 6_000; // b の retry-after が明けた
  inner.calls.length = 0;
  assert.equal(await router.complete("a", PROMPT, OPTS), "ok:b");
  assert.deepEqual(router.cooling(), { a: 3_600_000 - 6_000 });
});

test("router rethrows unclassified failures and aborts without switching; all cooling is an error", async () => {
  const inner = scripted({ a: ["bad request"] });
  const router = new RoutedLlm(inner, { fallbacks: ["b"], cooldownMs: COOLDOWN });
  await assert.rejects(router.complete("a", PROMPT, OPTS), /bad request/);
  assert.deepEqual(inner.calls, ["a"]);

  const ac = new AbortController();
  ac.abort();
  const aborting: LlmClient = { complete: async () => Promise.reject(new Error("timeout")) };
  await assert.rejects(new RoutedLlm(aborting, { fallbacks: ["b"], cooldownMs: COOLDOWN }).complete("a", PROMPT, { ...OPTS, signal: ac.signal }), /timeout/);

  const down = scripted({ a: ["503"], b: ["503"] });
  await assert.rejects(new RoutedLlm(down, { fallbacks: ["b"], cooldownMs: COOLDOWN }).complete("a", PROMPT, OPTS), AllModelsCoolingError);
});

test("ideas record the model that actually answered, and the failed model is reported as a warning", async () => {
  const deps = mockDeps();
  const [primary] = deps.config.harness.generator_models;
  deps.config.harness.generator_models = [primary!];
  deps.config.harness.routing.fallback_models = ["backup/model"];
  const failing: LlmClient = {
    complete: (model, prompt, o) => (model === primary ? Promise.reject(new Error("402 insufficient credits")) : deps.llm.complete(model, prompt, o)),
  };
  const llm = new RoutedLlm(failing, { fallbacks: ["backup/model"], cooldownMs: COOLDOWN });
  const { record } = await runBrainstorm({ runId: "routed" }, { ...deps, llm });
  assert.ok(record.ideas.length > 0);
  assert.ok(record.ideas.every((i) => i.model === "backup/model"));
  assert.ok(record.errors.some((e) => e.model === primary && e.message.startsWith("exhausted")));
});

test("the pi subprocess only receives allow-listed environment variables", () => {
  const env = childEnv({ PATH: "/bin", HOME: "/h", LC_ALL: "C", PI_HOME: "/p", OPENROUTER_API_KEY: "k", HTTPS_PROXY: "http://proxy", GITHUB_TOKEN: "secret", AWS_SECRET_ACCESS_KEY: "s" });
  assert.deepEqual(Object.keys(env).sort(), ["HOME", "HTTPS_PROXY", "LC_ALL", "OPENROUTER_API_KEY", "PATH", "PI_HOME"]);
});

test("a 401 fails fast: no switch to another model and no retry", async () => {
  const inner = scripted({ a: ['401: {"message":"Invalid API key"}'] });
  const router = new RoutedLlm(inner, { fallbacks: ["b"], cooldownMs: COOLDOWN });
  let attempts = 0;
  await assert.rejects(
    withRetry(() => (attempts++, router.complete("a", PROMPT, OPTS)), { retries: 2, baseDelayMs: 0 }),
    (e) => e instanceof AuthFailedError && /check the API key/.test(e.message),
  );
  assert.equal(attempts, 1);
  assert.deepEqual(inner.calls, ["a"]);
  assert.deepEqual(router.cooling(), {}, "an auth failure does not cool the model");
});

test("pi errors drop Node's own warnings; locatePi finds executables on PATH", () => {
  const stderr = "(node:60) [PERM0002] SecurityWarning: The flag --allow-child-process must be used with extreme caution.\n(Use `node --trace-warnings ...` to show where the warning was created)\n401: invalid key";
  assert.equal(withoutNodeWarnings(stderr), "401: invalid key");
  assert.ok(locatePi("sh"));
  assert.equal(locatePi("definitely-not-installed-xyz"), null);
  assert.equal(locatePi("/nonexistent/pi"), null);
});

test("a pi call that runs past the timeout fails as transient, so the router switches models", async () => {
  process.env.PI_FAKE_SLEEP_MS = JSON.stringify({ slow: 5_000 });
  try {
    const pi = new PiCliLlm({ bin: join(ROOT, "tests/fixtures/fake-pi.ts"), timeoutMs: 300 });
    const err = await pi.complete("slow", PROMPT, OPTS).then(() => null, (e: Error) => e);
    assert.match(err?.message ?? "", /pi slow timed out after 0s/);
    assert.equal(classifyFailure(err), "transient");
    assert.equal(classifyFailure(new Error("pi m exited 1: Response was truncated: the model reached its output token limit.")), "transient");
  } finally {
    delete process.env.PI_FAKE_SLEEP_MS;
  }
});

test("retries are reported and wait for the cooldown that all-models-cooling names, up to a cap", async () => {
  const seen: [number, number][] = [];
  let n = 0;
  const started = Date.now();
  const out = await withRetry(
    async () => {
      if (n++ === 0) throw new AllModelsCoolingError("all cooling", 120);
      return "ok";
    },
    { retries: 2, baseDelayMs: 1, onRetry: (_e, attempt, delay) => seen.push([attempt, delay]) },
  );
  assert.equal(out, "ok");
  assert.deepEqual(seen, [[1, 120]]);
  assert.ok(Date.now() - started >= 100, "waited for the cooldown, not just the 1 ms backoff");

  const capped: number[] = [];
  await withRetry(
    async (a) => {
      if (a === 0) throw new AllModelsCoolingError("all cooling", 3_600_000);
    },
    { retries: 1, baseDelayMs: 1, maxRetryAfterMs: 5, onRetry: (_e, _a, d) => capped.push(d) },
  );
  assert.deepEqual(capped, [5]);
});
