import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AGENT_TOOLS, findTool, runTool, type ToolEnv } from "../src/agent/tools.ts";
import { BRAINSTORM_PARAMS, brainstorm, getIdea, reviewIdea, SEARCH_PARAMS, searchIdeas } from "../src/agent/usecases.ts";
import type { ChatPrompt, LlmClient } from "../src/harness/types.ts";
import { ADMIN, mockDeps, ROOT } from "./helpers.ts";

function envFor(deps = mockDeps()): ToolEnv & { deps: ReturnType<typeof mockDeps> } {
  return { deps, store: deps.store, actor: ADMIN, runDeps: () => deps };
}

async function call(name: string, params: unknown, env: ToolEnv) {
  return runTool(findTool(name)!, params, env);
}

function errorCode(outcome: Awaited<ReturnType<typeof call>>): string | undefined {
  return outcome.ok ? undefined : outcome.result.error.code;
}

test("tool schemas declare exactly the parameters the use cases accept", () => {
  assert.deepEqual(AGENT_TOOLS.map((t) => t.name), ["brainstorm", "search_ideas", "get_idea", "review_idea"]);
  const props = (name: string) => Object.keys((findTool(name)!.parameters as { properties: object }).properties).sort();
  assert.deepEqual(props("brainstorm"), [...BRAINSTORM_PARAMS].sort());
  assert.deepEqual(props("search_ideas"), [...SEARCH_PARAMS].sort());
  for (const t of AGENT_TOOLS) assert.equal((t.parameters as { additionalProperties: boolean }).additionalProperties, false, t.name);
  assert.deepEqual(AGENT_TOOLS.filter((t) => t.readOnly).map((t) => t.name), ["search_ideas", "get_idea"]);
});

test("brainstorm passes constraints and audience to the generator and returns the run contract", async () => {
  const deps = mockDeps();
  const prompts: string[] = [];
  const llm: LlmClient = { complete: (m: string, p: ChatPrompt, o) => (prompts.push(p.user), deps.llm.complete(m, p, o)) };
  const res = await brainstorm({ theme: "local transit", constraints: ["no smartphone needed", "budget under $1,000"], audience: "older people living alone", run_id: "agent-1" }, { ...deps, llm }, ADMIN);

  assert.equal(res.schema, "brainstorm.run.v1");
  assert.equal(res.run_id, "agent-1");
  assert.equal(res.reused, false);
  assert.deepEqual(res.request, { theme: "local transit", constraints: ["no smartphone needed", "budget under $1,000"], audience: "older people living alone" });
  assert.ok(res.selected.length > 0);
  for (const i of res.selected) {
    assert.match(i.idea_id, /^agent-1:\d+$/);
    assert.ok(i.content.title && i.content.who);
    assert.equal(i.status, "pending");
    assert.ok(i.evaluation.estimated_scores);
  }
  const generate = prompts.find((p) => p.includes("step: generate"))!;
  assert.ok(generate.includes("  - no smartphone needed") && generate.includes("  - budget under $1,000") && generate.includes("Intended users: older people living alone"));
  const [stored] = deps.store.loadRuns();
  assert.deepEqual(stored!.constraints, ["no smartphone needed", "budget under $1,000"]);
  assert.equal(stored!.audience, "older people living alone");
});

test("an existing run_id returns the stored result without model calls; different inputs conflict", async () => {
  const env = envFor();
  const first = await call("brainstorm", { theme: "disaster preparedness", run_id: "idem" }, env);
  assert.ok(first.ok);
  const callsAfterFirst = env.deps.llm.calls.length;

  const again = await call("brainstorm", { theme: "disaster preparedness", run_id: "idem" }, env);
  assert.ok(again.ok);
  assert.equal((again.result as { reused: boolean }).reused, true);
  assert.deepEqual((again.result as { selected: unknown }).selected, (first.result as { selected: unknown }).selected);
  assert.equal(env.deps.llm.calls.length, callsAfterFirst);
  assert.equal(env.store.loadRuns().length, 1);

  assert.equal(errorCode(await call("brainstorm", { theme: "childcare", run_id: "idem" }, env)), "run_id_conflict");
});

test("invalid and unsupported brainstorm inputs fail before any model call", async () => {
  const env = envFor();
  assert.equal(errorCode(await call("brainstorm", { goals: ["x"] }, env)), "unsupported_option");
  assert.equal(errorCode(await call("brainstorm", { idea_count: 5 }, env)), "unsupported_option");
  assert.equal(errorCode(await call("brainstorm", { colour: "red" }, env)), "invalid_input");
  assert.equal(errorCode(await call("brainstorm", { theme: "  " }, env)), "invalid_input");
  assert.equal(errorCode(await call("brainstorm", { constraints: "no smartphone needed" }, env)), "invalid_input");
  assert.equal(errorCode(await call("brainstorm", { run_id: "has space" }, env)), "invalid_input");
  const bad = await call("brainstorm", { goals: ["x"] }, env);
  assert.ok(!bad.ok && bad.result.schema === "brainstorm.error.v1" && bad.result.error.field === "goals");
  assert.equal(env.deps.llm.calls.length, 0);
  assert.equal(env.store.loadRuns().length, 0);
});

test("a run where every generator fails maps to run_failed with the run id", async () => {
  const deps = mockDeps();
  const llm: LlmClient = { complete: () => Promise.reject(new Error("down")) };
  const out = await runTool(findTool("brainstorm")!, { run_id: "dead" }, { store: deps.store, actor: ADMIN, runDeps: () => ({ ...deps, llm }) });
  assert.ok(!out.ok);
  assert.equal(out.result.error.code, "run_failed");
  assert.equal((out.result.error.details as { run_id: string }).run_id, "dead");
});

test("search_ideas filters, pages stably across new runs and has no side effects", async () => {
  const deps = mockDeps();
  await brainstorm({ run_id: "s-1", theme: "transport" }, deps, ADMIN);
  await brainstorm({ run_id: "s-2", theme: "disaster preparedness" }, deps, ADMIN);
  const history = join(deps.config.harness.data_dir, "history.jsonl");
  const before = readFileSync(history, "utf8");

  const all = searchIdeas({ limit: 50 }, deps.store);
  assert.equal(all.schema, "brainstorm.search.v1");
  assert.ok(all.items.every((i) => i.status !== "rejected"), "rejected ideas are hidden by default");
  assert.equal(all.items[0]!.run_id, "s-2", "newest run first");
  const withRejected = searchIdeas({ status: ["pending", "rejected"], limit: 50 }, deps.store);
  assert.ok(withRejected.total > all.total);

  assert.ok(searchIdeas({ theme: "disaster preparedness" }, deps.store).items.every((i) => i.run_id === "s-2"));
  const probe = all.items[0]!;
  const byQuery = searchIdeas({ query: probe.title.slice(0, 6) }, deps.store);
  assert.ok(byQuery.items.some((i) => i.idea_id === probe.idea_id));
  assert.ok(searchIdeas({ min_score: 0.99 }, deps.store).items.every((i) => (i.estimated_total ?? 0) >= 0.99));

  const page1 = searchIdeas({ limit: 2 }, deps.store);
  assert.equal(page1.items.length, 2);
  assert.ok(page1.next_cursor);
  await brainstorm({ run_id: "s-3" }, deps, ADMIN); // 新しい run が追記されても続きのページはずれない
  const page2 = searchIdeas({ limit: 2, cursor: page1.next_cursor }, deps.store);
  assert.deepEqual(page2.items.map((i) => i.idea_id), all.items.slice(2, 4).map((i) => i.idea_id));

  const bytesBefore = readFileSync(history, "utf8");
  searchIdeas({ query: "x" }, deps.store);
  getIdea({ idea_id: probe.idea_id }, deps.store);
  assert.equal(readFileSync(history, "utf8"), bytesBefore);
  assert.ok(bytesBefore.startsWith(before));
});

test("get_idea returns provenance and review reasons; review_idea records the reason", async () => {
  const env = envFor();
  const run = await brainstorm({ run_id: "g-1", theme: "elder care", constraints: ["nights only"] }, env.deps, ADMIN);
  const id = run.selected[0]!.idea_id;

  const reviewed = await call("review_idea", { idea_id: id, verdict: "accept", reason: "easy to pilot small" }, env);
  assert.ok(reviewed.ok);
  assert.deepEqual(reviewed.result, { schema: "brainstorm.review.v1", idea_id: id, title: run.selected[0]!.content.title, previous_status: "pending", status: "accepted", reason: "easy to pilot small" });

  const detail = getIdea({ idea_id: id }, env.store);
  assert.equal(detail.schema, "brainstorm.idea.v1");
  assert.equal(detail.idea.status, "accepted");
  assert.equal(detail.provenance.theme, "elder care");
  assert.deepEqual(detail.provenance.constraints, ["nights only"]);
  assert.ok(detail.provenance.seeds.length > 0 && detail.provenance.facets.operator);
  assert.deepEqual(detail.reviews.map((r) => [r.status, r.reason]), [["accepted", "easy to pilot small"]]);

  assert.equal(errorCode(await call("get_idea", { idea_id: "nope:0" }, env)), "not_found");
  assert.equal(errorCode(await call("review_idea", { idea_id: id, verdict: "maybe" }, env)), "invalid_input");
  assert.equal(errorCode(await call("review_idea", { idea_id: "nope:0", verdict: "accept" }, env)), "not_found");
});

test("history written before constraints, audience and review reasons still loads", async () => {
  const deps = mockDeps();
  const run = await brainstorm({ run_id: "legacy" }, deps, ADMIN);
  const id = run.selected[0]!.idea_id;
  // 旧形式: run に constraints / audience が無く、review に reason が無い。
  const record = deps.store.loadRuns()[0]!;
  const { constraints: _c, audience: _a, ...legacy } = record;
  const legacyStore = mockDeps().store;
  legacyStore.appendEvent(legacy);
  legacyStore.appendEvent({ type: "review", idea_id: id, status: "rejected", ts: "2026-01-01T00:00:00.000Z" });

  const detail = getIdea({ idea_id: id }, legacyStore);
  assert.deepEqual(detail.provenance.constraints, []);
  assert.equal(detail.provenance.audience, null);
  assert.deepEqual(detail.reviews, [{ status: "rejected", reason: null, ts: "2026-01-01T00:00:00.000Z" }]);
  assert.equal(reviewIdea({ idea_id: id, verdict: "accept" }, legacyStore, ADMIN).previous_status, "rejected");
});

test("CLI --json prints only contract JSON to stdout and uses the documented exit codes", () => {
  const { config } = mockDeps();
  const data = config.harness.data_dir;
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args, "--data", data, "--json"], { encoding: "utf8" });

  const run = cli("run", "--mock", "--offline", "--run-id", "cli-1", "--constraint", "no electricity", "--audience", "elementary school students");
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(result.schema, "brainstorm.run.v1");
  assert.deepEqual(result.request.constraints, ["no electricity"]);
  assert.match(run.stderr, /\[seed\]/, "progress goes to stderr");

  const id = result.selected[0].idea_id;
  const found = JSON.parse(cli("search", "--run-id", "cli-1", "--limit", "1").stdout);
  assert.equal(found.items.length, 1);
  assert.equal(JSON.parse(cli("show", id).stdout).idea.idea_id, id);
  assert.equal(JSON.parse(cli("review", id, "reject", "--reason", "too heavy").stdout).reason, "too heavy");

  const missing = cli("show", "nope:0");
  assert.equal(missing.status, 3);
  assert.equal(JSON.parse(missing.stdout).error.code, "not_found");
  const invalid = cli("review", id, "maybe");
  assert.equal(invalid.status, 2);
  assert.equal(JSON.parse(invalid.stdout).error.code, "invalid_input");
  const conflict = cli("run", "--mock", "--offline", "--run-id", "cli-1", "--theme", "other");
  assert.equal(conflict.status, 3);
  assert.equal(JSON.parse(conflict.stdout).error.code, "run_id_conflict");

  const text = execFileSync(process.execPath, [join(ROOT, "src/cli.ts"), "search", "--data", data, "--status", "rejected"], { encoding: "utf8" });
  assert.match(text, /\(\d+ of \d+\)/);
});
