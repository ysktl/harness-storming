import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { AgentError } from "../src/agent/contract.ts";
import { brainstorm, getIdea, resolveIdeaRef, reviewIdea } from "../src/agent/usecases.ts";
import { formatDetail, formatRun, formatSearch, makePaint, makeShortener, type FormatOptions } from "../src/ui/format.ts";
import { progressPrinter, withHeartbeat } from "../src/ui/progress.ts";
import { buildReport } from "../src/ui/report.ts";
import { type Decision, terminalDecider, triage } from "../src/ui/triage.ts";
import { searchIdeas } from "../src/agent/usecases.ts";
import { ADMIN, mockDeps, ROOT } from "./helpers.ts";

const plain = (runIds: string[]): FormatOptions => ({ paint: makePaint(false), short: makeShortener(runIds), surface: "cli" });

test("short idea ids resolve by unique prefix and latest; ambiguity lists candidates", async () => {
  const deps = mockDeps();
  await brainstorm({ run_id: "dup-alpha" }, deps, ADMIN);
  await brainstorm({ run_id: "dup-beta" }, deps, ADMIN);
  const store = deps.store;
  const first = store.loadRuns()[0]!.ideas[0]!.idea_id;
  const lastRun = store.loadRuns()[1]!;

  assert.equal(resolveIdeaRef(store, first), first);
  assert.equal(resolveIdeaRef(store, "dup-a:0"), "dup-alpha:0");
  assert.equal(resolveIdeaRef(store, "latest:0"), `${lastRun.run_id}:0`);
  assert.equal(getIdea({ idea_id: "dup-b:0" }, store).idea.idea_id, "dup-beta:0");
  assert.equal(reviewIdea({ idea_id: "latest:0", verdict: "reject" }, store, ADMIN).idea_id, "dup-beta:0");

  assert.throws(() => resolveIdeaRef(store, "dup:0"), (e: unknown) => e instanceof AgentError && e.code === "invalid_input" && JSON.stringify(e.details).includes("dup-alpha"));
  assert.throws(() => resolveIdeaRef(store, "zzz:0"), (e: unknown) => e instanceof AgentError && e.code === "not_found");
  assert.throws(() => resolveIdeaRef(store, "dup-a:999"), (e: unknown) => e instanceof AgentError && e.code === "not_found");
  assert.ok(searchIdeas({ run_id: "latest", status: ["pending", "accepted", "rejected"] }, store).items.every((i) => i.run_id === "dup-beta"));
});

test("the shortener keeps at least 8 characters and grows until runs are distinguishable", () => {
  const short = makeShortener(["9de84901-4318-4d9e-8569-80a1b6157ae5", "experiment-01", "experiment-02", "a1"]);
  assert.equal(short("9de84901-4318-4d9e-8569-80a1b6157ae5:12"), "9de84901:12");
  assert.equal(short("experiment-01:3"), "experiment-01:3");
  assert.equal(short("a1:0"), "a1:0");
  assert.equal(short("unknown:1"), "unknown:1");
});

test("run, search and detail output show estimates, short ids and next steps; color only when asked", async () => {
  const deps = mockDeps();
  const run = await brainstorm({ run_id: "fmt-run-long-id", constraints: ["nights only"] }, deps, ADMIN);
  const o = plain(["fmt-run-long-id"]);
  const text = formatRun(run, o);
  assert.match(text, /requirements {2}nights only/);
  assert.match(text, /est\. \d\.\d\d \(novelty/);
  assert.match(text, /Next steps:\n {2}node src\/cli\.ts triage --run-id fmt-run-/);
  assert.ok(!text.includes("\x1b["));
  assert.ok(formatRun(run, { ...o, paint: makePaint(true) }).includes("\x1b["));
  assert.match(formatRun(run, { ...o, surface: "pi" }), /\/brainstorm-triage fmt-run-/);

  const search = formatSearch(searchIdeas({ limit: 2 }, deps.store), o);
  assert.match(search, /\(2 of \d+\)  more: --cursor/);
  const detail = formatDetail(getIdea({ idea_id: run.selected[0]!.idea_id }, deps.store), o);
  assert.match(detail, /axes {10}target/);
  assert.match(detail, /review fmt-run-[^ ]+ accept/);
});

test("triage records decisions as they are made and stops on quit or end of input", async () => {
  const deps = mockDeps();
  const run = await brainstorm({ run_id: "tri" }, deps, ADMIN);
  assert.ok(run.selected.length >= 3);

  const script: Decision[] = [{ action: "accept", reason: "easy to try" }, { action: "reject" }, { action: "quit" }];
  const summary = await triage(deps.store, { run: "tri" }, async () => script.shift()!, ADMIN);
  assert.deepEqual(summary, { total: run.selected.length, accepted: 1, rejected: 1, skipped: 0, remaining: run.selected.length - 2 });
  const pending = await triage(deps.store, { run: "latest" }, async () => ({ action: "quit" }), ADMIN);
  assert.equal(pending.total, run.selected.length - 2, "decided ideas are no longer pending");

  // 端末入力: d で詳細、不正なキーで再入力、a と理由、EOF で終了
  const lines = ["d", "x", "a", "cheap", null];
  const out: string[] = [];
  const decide = terminalDecider(async () => lines.shift() ?? null, (t) => out.push(t), plain(["tri"]));
  const s2 = await triage(deps.store, { run: "tri" }, decide, ADMIN);
  assert.equal(s2.accepted, 1);
  assert.equal(s2.remaining, s2.total - 1);
  assert.ok(out.some((t) => t.includes("axes")), "detail was printed");
  assert.ok(out.some((t) => t.includes("a / r / s / d / q")), "invalid key was explained");
  const reviewed = deps.store.loadRuns()[0]!.ideas.filter((i) => i.status === "accepted");
  assert.equal(reviewed.length, 2);
  assert.ok(reviewed.some((i) => deps.store.loadReviews(i.idea_id).some((r) => r.reason === "cheap")));
});

test("the HTML report escapes model output and contains filters and copy commands", async () => {
  const deps = mockDeps();
  await brainstorm({ run_id: "rep" }, deps, ADMIN);
  const [record] = deps.store.loadRuns();
  record!.run_id = "evil";
  record!.ideas = record!.ideas.map((i, n) => ({ ...i, idea_id: `evil:${n}`, idea: { ...i.idea, title: `<script>alert(${n})</script>`, who: `"><img src=x onerror=alert(1)>` } }));
  deps.store.appendEvent(record!);

  const { html, runs, ideas } = buildReport(deps.store, { run: "evil" });
  assert.equal(runs, 1);
  assert.equal(ideas, record!.ideas.length);
  assert.equal(html.match(/<script>/g)?.length, 1, "only the page's own script tag");
  assert.ok(html.includes("&lt;script&gt;alert(0)&lt;/script&gt;"));
  assert.ok(!html.includes("<img"));
  assert.ok(html.includes('data-copy="node src/cli.ts review evil:0 accept --reason &quot;&quot;"'));
  assert.ok(html.includes('data-filter-status="rejected"'));
  assert.equal(buildReport(deps.store).runs, 2);
});

test("progress shows step numbers and elapsed time only in pretty mode", () => {
  const lines: string[] = [];
  let t = 0;
  const pretty = progressPrinter((l) => lines.push(l), true, () => t);
  t = 102_000;
  pretty("gate", "model 15 ideas, 13 passed");
  progressPrinter((l) => lines.push(l), false)("gate", "model 15 ideas, 13 passed");
  assert.deepEqual(lines, ["[3/5 generate] model 15 ideas, 13 passed  (1:42)\n", "[gate] model 15 ideas, 13 passed\n"]);
});

test("a heartbeat line appears when progress goes quiet, and stops with stop()", async () => {
  const lines: string[] = [];
  const beat = withHeartbeat((stage, msg) => lines.push(`${stage}: ${msg}`), 30);
  beat.progress("generate", "waiting for 2 models");
  await new Promise((r) => setTimeout(r, 120));
  beat.stop();
  const count = lines.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(lines[0], "generate: waiting for 2 models");
  assert.ok(lines.slice(1).length >= 1 && lines.slice(1).every((l) => l.startsWith("generate: still waiting for the model")), lines.join("\n"));
  assert.equal(lines.length, count, "no more lines after stop()");
});

test("CLI brief, triage from stdin and report work end to end", () => {
  const { config } = mockDeps();
  const data = config.harness.data_dir;
  const cli = (args: string[], input?: string) => spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args, "--data", data], { encoding: "utf8", ...(input !== undefined ? { input } : {}) });

  const brief = join(data, "brief.yaml");
  writeFileSync(brief, "theme: getting around in rural areas\nconstraints:\n  - no smartphone needed\naudience: older people\n");
  const run = cli(["run", "--mock", "--offline", "--brief", brief, "--constraint", "at night", "--audience", "students", "--json"]);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout).request, { theme: "getting around in rural areas", constraints: ["no smartphone needed", "at night"], audience: "students" });

  writeFileSync(brief, "theme: x\ngoals: [y]\n");
  const bad = cli(["run", "--mock", "--offline", "--brief", brief, "--json"]);
  assert.equal(bad.status, 2);
  assert.equal(JSON.parse(bad.stdout).error.code, "unsupported_option");

  const tri = cli(["triage", "--run-id", "latest"], "a\ngood\ns\n");
  assert.equal(tri.status, 0, tri.stderr);
  assert.match(tri.stdout, /accept 1 \/ reject 0 \/ skip 1/);

  const out = join(data, "out.html");
  const rep = cli(["report", "--out", out]);
  assert.equal(rep.status, 0, rep.stderr);
  assert.match(readFileSync(out, "utf8"), /^<!doctype html>/);
  assert.equal(cli(["report", "--run-id", "nope"]).status, 3);
});
