import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CallBudget, RateLimitedLlm } from "../src/adapters/ratelimit.ts";
import { brainstormLoop } from "../src/agent/usecases.ts";
import { runLoop } from "../src/harness/loop.ts";
import { type RunResult, runBrainstorm } from "../src/harness/runner.ts";
import type { LlmClient } from "../src/harness/types.ts";
import { ADMIN, mockDeps, ROOT } from "./helpers.ts";

test("loop runs the requested number of runs in parallel and repels ideas across concurrent runs", async () => {
  const deps = mockDeps();
  const budget = new CallBudget(null);
  const done: string[] = [];
  const res = await brainstormLoop({ runs: 6, concurrency: 3 }, { ...deps, llm: new RateLimitedLlm(deps.llm, null, budget) }, ADMIN, {
    budget,
    onRunDone: (r) => done.push(r.run_id),
  });

  assert.equal(res.schema, "brainstorm.loop.v1");
  assert.equal(res.stopped_by, "runs");
  assert.deepEqual(res.runs, { ok: 6, failed: 0, run_ids: res.runs.run_ids });
  assert.equal(new Set(done).size, 6);
  assert.ok(done.every((id) => id.startsWith(`${res.loop_id}-`)));
  assert.equal(res.model_calls, deps.llm.calls.length);
  assert.ok(res.ideas.generated > 0 && res.ideas.passed_gate <= res.ideas.generated && res.ideas.selected <= res.ideas.passed_gate);

  const runs = deps.store.loadRuns();
  assert.equal(runs.length, 6);
  assert.ok(runs.every((r) => r.actor === ADMIN.id));
  const selectedTitles = runs.flatMap((r) => r.ideas.filter((i) => i.reject_reason === null).map((i) => i.idea.title));
  assert.equal(new Set(selectedTitles).size, selectedTitles.length, "the same idea was selected by two runs");
});

test("loop stops when the call budget runs out", async () => {
  const deps = mockDeps();
  const budget = new CallBudget(12);
  const res = await brainstormLoop({ runs: 50, concurrency: 1 }, { ...deps, llm: new RateLimitedLlm(deps.llm, null, budget) }, ADMIN, { budget });
  assert.equal(res.stopped_by, "budget");
  assert.ok(res.runs.ok + res.runs.failed < 50);
  assert.equal(budget.used, 12);
});

test("loop stops after consecutive failures and on the soft stop signal", async () => {
  const deps = mockDeps();
  const down: LlmClient = { complete: () => Promise.reject(new Error("down")) };
  const res = await brainstormLoop({ runs: 20, concurrency: 1 }, { ...deps, llm: down }, ADMIN, { budget: new CallBudget(null) });
  assert.equal(res.stopped_by, "failures");
  assert.equal(res.runs.failed, deps.config.harness.loop.max_consecutive_failures);
  assert.equal(res.runs.ok, 0);

  const stop = new AbortController();
  let started = 0;
  const outcome = await runLoop(
    { runs: null, durationMs: null, concurrency: 2, maxConsecutiveFailures: 3 },
    {
      runOne: async () => {
        if (++started === 3) stop.abort();
        return {} as RunResult;
      },
      stopSignal: stop.signal,
    },
  );
  assert.equal(outcome.stoppedBy, "stopped");
  assert.ok(outcome.started >= 3 && outcome.started <= 4, "no new runs after the stop signal (in-flight ones finish)");
});

test("loop stops on duration", async () => {
  let t = 0;
  const outcome = await runLoop(
    { runs: null, durationMs: 1000, concurrency: 1, maxConsecutiveFailures: 3 },
    { runOne: async () => ((t += 300), {} as RunResult), now: () => t },
  );
  assert.equal(outcome.stoppedBy, "duration");
  assert.equal(outcome.started, 4);
});

test("CLI loop prints a summary and the JSON contract", () => {
  const data = mkdtempSync(join(tmpdir(), "brainstorm-loop-"));
  const run = (args: string[]) => spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), "loop", ...args, "--mock", "--offline", "--data", data], { encoding: "utf8" });
  const human = run(["--runs", "3", "--concurrency", "2"]);
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /停止理由: 指定の run 数に達した/);
  assert.match(human.stdout, /run {6}成功 3 \/ 失敗 0/);
  assert.equal((human.stderr.match(/\[loop\] .* ok:/g) ?? []).length, 3);

  const json = run(["--duration", "1h", "--max-calls", "5", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const res = JSON.parse(json.stdout);
  assert.equal(res.schema, "brainstorm.loop.v1");
  assert.equal(res.stopped_by, "budget");
  assert.equal(res.model_calls, 5);

  const bad = run(["--duration", "soon", "--json"]);
  assert.equal(bad.status, 2);
});

test("a run repels ideas that a concurrent run put in the shared index, and adds its own", async () => {
  const probe = await runBrainstorm({ runId: "shared" }, mockDeps());
  const deps = mockDeps();
  const shared: number[][] = [];
  const first = await runBrainstorm({ runId: "shared" }, { ...deps, sharedIndex: shared });
  assert.equal(shared.length, first.record.ideas.filter((i) => i.reject_reason !== "similarity").length);

  // 別の履歴（ファイルには何も無い）でも、共有索引に入った案は反発される
  const other = mockDeps();
  const second = await runBrainstorm({ runId: "shared" }, { ...other, sharedIndex: shared });
  const seen = new Set(probe.record.ideas.map((i) => i.idea.title));
  assert.ok(second.record.ideas.filter((i) => seen.has(i.idea.title)).every((i) => i.reject_reason === "similarity"));
  assert.equal(other.store.loadVectors(other.embedder.id).length, second.record.ideas.length, "history file had only this run");
});
