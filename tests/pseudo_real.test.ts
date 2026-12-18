/**
 * 実モデルの代わりにスタブを使い、実モデルを呼ぶ経路を通しで確かめる。
 * - CLI → OllamaLlm → ローカルの偽 ollama: 送る options、事前確認、未 pull のモデル
 * - CLI → PiCliLlm → 子プロセス（tests/fixtures/fake-pi.ts）: 引数・環境変数・自動切替・冷却の保存
 * - pi 拡張 → PiRegistryLlm → ctx.modelRegistry（偽物）: ツールの契約・principal・切替
 * - OpenRouterEmbedder → ローカルの偽 /embeddings: 認証ヘッダと流量制限
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import brainstormExtension from "../.pi/extensions/brainstorm/index.ts";
import { HashEmbedder, OpenRouterEmbedder } from "../src/adapters/embedder.ts";
import { MockLlm } from "../src/adapters/llm.ts";
import { RateLimitedEmbedder, RateLimiter } from "../src/adapters/ratelimit.ts";
import { parse, stringify } from "yaml";
import { HistoryStore } from "../src/storage/history.ts";
import { ROOT } from "./helpers.ts";

const FAKE_PI = join(ROOT, "tests/fixtures/fake-pi.ts");
const GEN_A = "openrouter/vendor/model-a:free";
const GEN_B = "openrouter/vendor/model-b:free";

/** 既定の設定を写し、モデルだけを pi 経由のものに差し替えた設定ルート（CLI の --root、拡張の BRAINSTORM_ROOT）。 */
const PI_ROOT = (() => {
  const root = mkdtempSync(join(tmpdir(), "pseudo-pi-root-"));
  cpSync(join(ROOT, "config"), join(root, "config"), { recursive: true });
  const file = join(root, "config/harness.yaml");
  const h = parse(readFileSync(file, "utf8")) as Record<string, unknown> & { routing: Record<string, unknown> };
  Object.assign(h, { generator_models: [GEN_A, GEN_B], critic_model: GEN_A, scorer_model: GEN_A, embedding: { provider: "hash", model: "unused", dims: 512 } });
  h.routing.fallback_models = [GEN_B, GEN_A];
  writeFileSync(file, stringify(h));
  return root;
})();

type Call = { model: string; step: string | null; missing: string[]; env: string[] };

function cli(args: string[], data: string, env: Record<string, string>, root = PI_ROOT) {
  return spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args, "--data", data, "--root", root], {
    encoding: "utf8",
    env: { ...process.env, PI_BIN: FAKE_PI, ...env },
  });
}

// ---- ollama（OllamaLlm）------------------------------------------------------

/** ollama の /api/tags・/api/chat・/api/embed の偽物。chat には MockLlm の応答、embed にはハッシュ埋め込みを返し、受け取った本文を記録する。 */
async function fakeOllama(models: string[]) {
  const mock = new MockLlm();
  const hash = new HashEmbedder(64);
  const chats: { model: string; step: string; think?: boolean; options: Record<string, number> }[] = [];
  const embeds: { model: string; inputs: number }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const c of req) body += c;
    if (req.url === "/api/tags") return res.writeHead(200).end(JSON.stringify({ models: models.map((name) => ({ name, model: name })) }));
    if (req.url === "/api/embed") {
      const e = JSON.parse(body) as { model: string; input: string[] };
      embeds.push({ model: e.model, inputs: e.input.length });
      if (!models.includes(e.model)) return res.writeHead(404).end(JSON.stringify({ error: `model '${e.model}' not found` }));
      return res.writeHead(200).end(JSON.stringify({ embeddings: await hash.embed(e.input) }));
    }
    const b = JSON.parse(body) as { model: string; think?: boolean; options: Record<string, number>; messages: { content: string }[] };
    const step = /<!-- step: (\w+) -->/.exec(b.messages[1]!.content)?.[1] ?? "unknown";
    chats.push({ model: b.model, step, ...(b.think !== undefined ? { think: b.think } : {}), options: b.options });
    if (!models.includes(b.model)) return res.writeHead(404).end(JSON.stringify({ error: `model '${b.model}' not found` }));
    const text = await mock.complete(`ollama/${b.model}`, { system: b.messages[0]!.content, user: b.messages[1]!.content }, { temperature: 1, maxTokens: 1 });
    res.writeHead(200).end(JSON.stringify({ message: { role: "assistant", content: `<think>\n</think>\n${text}` }, done_reason: "stop" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, chats, embeds, close: () => server.close() };
}

/** spawnSync は待つ間イベントループを止め、同じプロセスの偽サーバが応答できないので、非同期で子プロセスを待つ。 */
function cliAsync(args: string[], data: string, env: Record<string, string>): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "src/cli.ts"), ...args, "--data", data], { env: { ...process.env, PI_BIN: join(ROOT, "tests/fixtures/does-not-exist"), ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("CLI with ollama: the shipped config runs without pi, sends temperature, num_predict and think, and strips <think>", async () => {
  const ollama = await fakeOllama(["qwen3:14b", "bge-m3"]);
  try {
    const res = await cliAsync(["run", "--offline", "--json"], mkdtempSync(join(tmpdir(), "pseudo-ollama-")), { OLLAMA_BASE_URL: ollama.url });
    assert.equal(res.status, 0, res.stderr);
    const run = JSON.parse(res.stdout);
    assert.ok(run.selected.length > 0);
    assert.ok(run.selected.every((i: { evaluation: { generated_by: string } }) => i.evaluation.generated_by === "ollama/qwen3:14b"));
    assert.ok(!res.stdout.includes("think>"), "the thinking block is not in any idea");
    assert.ok(ollama.chats.length > 0 && ollama.chats.every((c) => c.model === "qwen3:14b"));
    // 思考は設定どおり切る。制約チェックだけは思考を有効にする（思考なしではほぼ全案に「守る」と答える）。
    assert.ok(ollama.chats.every((c) => c.think === (c.step === "constraint")));
    assert.ok(ollama.chats.some((c) => c.step === "constraint"));
    assert.ok(ollama.chats.every((c) => c.options.num_predict === 4000 && c.options.num_ctx === 8192));
    // 発散は設定の temperature、構造化と採点は 0.2（pi の CLI では渡せなかった値）。
    assert.deepEqual([...new Set(ollama.chats.map((c) => c.options.temperature))].sort(), [0.2, 0.9]);
    // 類似度ゲートの埋め込みも ollama の bge-m3 で、生成モデルの出力を 1 回にまとめて送る。
    assert.ok(ollama.embeds.length > 0 && ollama.embeds.every((e) => e.model === "bge-m3" && e.inputs > 1));
  } finally {
    ollama.close();
  }
});

test("CLI with ollama: a model that is not pulled, or no ollama at all, is reported before any model call", async () => {
  const ollama = await fakeOllama(["llama3:8b"]);
  try {
    const missing = await cliAsync(["run", "--offline", "--json"], mkdtempSync(join(tmpdir(), "pseudo-ollama-missing-")), { OLLAMA_BASE_URL: ollama.url });
    assert.equal(missing.status, 5, missing.stderr);
    const err = JSON.parse(missing.stdout).error;
    assert.equal(err.field, "ollama");
    assert.match(err.message, /ollama pull qwen3:14b/);
    assert.match(err.message, /bge-m3/, "the embedding model is checked too");
    assert.equal(ollama.chats.length + ollama.embeds.length, 0);
  } finally {
    ollama.close();
  }
  const down = await cliAsync(["run", "--offline", "--json"], mkdtempSync(join(tmpdir(), "pseudo-ollama-down-")), { OLLAMA_BASE_URL: "http://127.0.0.1:9" });
  assert.equal(down.status, 5, down.stderr);
  assert.match(JSON.parse(down.stdout).error.message, /cannot reach ollama/);
});

function calls(log: string): Call[] {
  return readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Call);
}

test("CLI with the pi subprocess: isolation flags, env allow-list, fallback on 402, cooldown persisted across processes", () => {
  const data = mkdtempSync(join(tmpdir(), "pseudo-cli-"));
  const log = join(data, "calls.jsonl");
  const env = { PI_FAKE_LOG: log, PI_FAKE_FAIL: JSON.stringify({ [GEN_A]: "402 Insufficient credits" }), OPENROUTER_API_KEY: "sk-test", GITHUB_TOKEN: "must-not-leak" };

  const first = cli(["run", "--offline", "--json"], data, env);
  assert.equal(first.status, 0, first.stderr);
  const run = JSON.parse(first.stdout);
  assert.equal(run.schema, "brainstorm.run.v1");
  assert.ok(run.selected.length > 0);
  assert.ok(run.selected.every((i: { evaluation: { generated_by: string } }) => i.evaluation.generated_by === GEN_B));
  assert.ok(run.warnings.some((w: { model?: string; message: string }) => w.model === GEN_A && w.message.startsWith("exhausted")));

  const firstCalls = calls(log);
  assert.ok(firstCalls.every((c) => c.missing.length === 0), "every call passes the isolation flags");
  assert.ok(firstCalls.every((c) => c.env.includes("OPENROUTER_API_KEY") && !c.env.includes("GITHUB_TOKEN")));
  assert.equal(firstCalls.filter((c) => c.model === GEN_A).length, 1, "the failing model is tried once, then cools down");
  const health = JSON.parse(readFileSync(join(data, "model_health.json"), "utf8")) as Record<string, number>;
  assert.ok(health[GEN_A]! > Date.now() + 3_000_000, "402 cools the model for about an hour");

  // 別プロセスの 2 回目は、保存された冷却を読んで GEN_A を呼ばない。
  const second = cli(["run", "--offline", "--json"], data, env);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(calls(log).slice(firstCalls.length).filter((c) => c.model === GEN_A).length, 0);
});

test("CLI with the pi subprocess: 429 with retry-after cools only for that long; a broken pi is reported, not switched", () => {
  const data = mkdtempSync(join(tmpdir(), "pseudo-429-"));
  const res = cli(["run", "--offline", "--json"], data, { PI_FAKE_FAIL: JSON.stringify({ [GEN_A]: "429 Too Many Requests, retry-after 7" }) });
  assert.equal(res.status, 0, res.stderr);
  const health = JSON.parse(readFileSync(join(data, "model_health.json"), "utf8")) as Record<string, number>;
  const remaining = health[GEN_A]! - Date.now();
  assert.ok(remaining > 0 && remaining <= 7_000, `cooldown follows retry-after (${remaining} ms)`);

  const broken = cli(["run", "--offline", "--json"], mkdtempSync(join(tmpdir(), "pseudo-broken-")), { PI_BIN: join(ROOT, "tests/fixtures/does-not-exist") });
  assert.equal(broken.status, 5, "missing pi is caught before any model call");
  assert.equal(JSON.parse(broken.stdout).error.code, "environment");
  assert.equal(JSON.parse(broken.stdout).error.field, "pi");
});

test("CLI: an unwritable data directory is reported before any model call", { skip: process.getuid?.() === 0 }, () => {
  const data = mkdtempSync(join(tmpdir(), "pseudo-ro-"));
  const log = join(mkdtempSync(join(tmpdir(), "pseudo-ro-log-")), "calls.jsonl");
  writeFileSync(join(data, "history.jsonl"), "");
  chmodSync(join(data, "history.jsonl"), 0o444);
  const res = cli(["run", "--offline", "--json"], data, { PI_FAKE_LOG: log });
  assert.equal(res.status, 5, res.stderr);
  const err = JSON.parse(res.stdout).error;
  assert.equal(err.code, "environment");
  assert.match(err.message, /history\.jsonl/);
  assert.ok(!existsSync(log), "no model was called");
});

// ---- pi 拡張（PiRegistryLlm）-----------------------------------------------

type Tool = { name: string; execute: (id: string, params: unknown, signal: undefined, onUpdate: undefined, ctx: unknown) => Promise<{ structuredContent?: unknown; isError?: boolean }> };

function loadExtension() {
  const tools = new Map<string, Tool>();
  brainstormExtension({
    registerCommand: () => {},
    registerTool: (def) => tools.set(def.name, def as unknown as Tool),
    sendMessage: () => {},
  });
  return tools;
}

/** pi の modelRegistry の偽物。failing のモデルは stopReason error を返す。 */
function fakeRegistry(failing: Record<string, string>) {
  const mock = new MockLlm();
  const used: string[] = [];
  return {
    used,
    registry: {
      find: (provider: string, id: string) => ({ provider, id }),
      getApiKeyForProvider: async () => "sk-test",
      complete: async (m: { provider: string; id: string }, context: { systemPrompt?: string; messages: { content: { text: string }[] }[] }) => {
        const model = `${m.provider}/${m.id}`;
        used.push(model);
        if (failing[model]) return { content: [], stopReason: "error", errorMessage: failing[model] };
        const text = await mock.complete(model, { system: context.systemPrompt ?? "", user: context.messages[0]!.content[0]!.text }, { temperature: 1, maxTokens: 1 });
        return { content: [{ type: "text", text }], stopReason: "stop" };
      },
    },
  };
}

test("pi extension tools: the model-registry path switches models, acts as the agent principal, and returns the contract", async () => {
  const data = mkdtempSync(join(tmpdir(), "pseudo-ext-"));
  process.env.BRAINSTORM_DATA_DIR = data;
  process.env.BRAINSTORM_ROOT = PI_ROOT;
  try {
    const tools = loadExtension();
    const { registry, used } = fakeRegistry({ [GEN_A]: "503 upstream overloaded" });
    const ctx = { hasUI: false, modelRegistry: registry, ui: {} };

    const out = await tools.get("brainstorm")!.execute("1", { theme: "disaster preparedness", offline: true }, undefined, undefined, ctx);
    assert.ok(!out.isError, JSON.stringify(out.structuredContent));
    const run = out.structuredContent as { schema: string; run_id: string; selected: { idea_id: string; evaluation: { generated_by: string } }[] };
    assert.equal(run.schema, "brainstorm.run.v1");
    assert.ok(run.selected.length > 0 && run.selected.every((i) => i.evaluation.generated_by === GEN_B));
    assert.ok(used.includes(GEN_A) && used.includes(GEN_B));

    const store = new HistoryStore(data);
    assert.equal(store.loadRuns()[0]!.actor, "agent");
    const review = await tools.get("review_idea")!.execute("2", { idea_id: run.selected[0]!.idea_id, verdict: "accept" }, undefined, undefined, ctx);
    assert.ok(!review.isError);
    assert.equal(store.loadReviews(run.selected[0]!.idea_id)[0]!.actor, "agent");
  } finally {
    delete process.env.BRAINSTORM_DATA_DIR;
    delete process.env.BRAINSTORM_ROOT;
  }
});

// ---- OpenRouter 埋め込み ----------------------------------------------------

test("OpenRouter embeddings: bearer auth, order by index, and calls go through the provider rate limit", async () => {
  const seen: { auth: string | undefined; at: number }[] = [];
  let active = 0;
  let peak = 0;
  const server = createServer(async (req, res) => {
    peak = Math.max(peak, ++active);
    let body = "";
    for await (const c of req) body += c;
    const input = (JSON.parse(body) as { input: string[] }).input;
    seen.push({ auth: req.headers.authorization, at: Date.now() });
    await new Promise((r) => setTimeout(r, 10));
    active--;
    const data = input.map((t, index) => ({ index, embedding: [t.length, 1, 0] })).reverse();
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const limiter = new RateLimiter({ default: { rpm: 100, concurrency: 1 } }, 0);
    const embedder = new RateLimitedEmbedder(new OpenRouterEmbedder("openai/text-embedding-3-small", async () => "sk-test", base), limiter, "openrouter");
    const results = await Promise.all([embedder.embed(["a", "bbb"]), embedder.embed(["cc"]), embedder.embed(["dddd"])]);
    assert.equal(peak, 1, "concurrency 1 holds for embeddings too");
    assert.ok(seen.every((s) => s.auth === "Bearer sk-test"));
    const first = results[0]!;
    assert.ok(first[0]![0]! < first[1]![0]!, "vectors come back in input order");
    assert.equal(embedder.id, "openrouter:openai/text-embedding-3-small");
  } finally {
    server.close();
  }
});
