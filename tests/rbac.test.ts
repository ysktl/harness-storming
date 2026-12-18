import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CallBudget } from "../src/adapters/ratelimit.ts";
import { actorFor, AGENT_PRINCIPAL, humanPrincipal } from "../src/agent/authz.ts";
import { AgentError } from "../src/agent/contract.ts";
import { findTool, runTool } from "../src/agent/tools.ts";
import { brainstormLoop } from "../src/agent/loop.ts";
import { brainstorm, getIdea, reviewIdea } from "../src/agent/usecases.ts";
import { parseRbac } from "../src/harness/config.ts";
import { ADMIN, mockDeps, ROOT } from "./helpers.ts";

const RBAC = parseRbac({
  roles: { viewer: ["read", "report"], reviewer: ["read", "report", "review"], operator: ["read", "report", "review", "run"], admin: ["read", "report", "review", "run", "loop"] },
  principals: { agent: { role: "operator", max_runs_per_hour: 2 }, alice: { role: "reviewer" } },
  default: { role: "viewer" },
});

function code(e: unknown): string | undefined {
  return e instanceof AgentError ? e.code : undefined;
}

test("rbac.yaml is validated when loaded", () => {
  assert.throws(() => parseRbac({ roles: { x: ["fly"] }, default: { role: "x" } }), /roles\.x\[0\]/);
  assert.throws(() => parseRbac({ roles: { x: ["read"] }, default: { role: "nobody" } }), /unknown role nobody/);
  assert.throws(() => parseRbac({ roles: { x: ["read"] } }), /default/);
  assert.equal(actorFor(RBAC, "mallory").role, "viewer", "unknown principals get the default role");
  assert.equal(humanPrincipal({ BRAINSTORM_PRINCIPAL: " alice " }), "alice");
});

test("roles gate writes in the use-case layer and records who did them", async () => {
  const deps = mockDeps();
  const viewer = actorFor(RBAC, "mallory");
  const reviewer = actorFor(RBAC, "alice");
  await assert.rejects(brainstorm({ run_id: "v" }, deps, viewer), (e) => code(e) === "forbidden");
  await assert.rejects(brainstorm({ run_id: "v" }, deps, reviewer), (e) => code(e) === "forbidden");

  const run = await brainstorm({ run_id: "op" }, deps, actorFor(RBAC, "agent"));
  const id = run.selected[0]!.idea_id;
  assert.equal(getIdea({ idea_id: id }, deps.store).provenance.actor, "agent");
  assert.throws(() => reviewIdea({ idea_id: id, verdict: "accept" }, deps.store, viewer), (e) => code(e) === "forbidden");
  reviewIdea({ idea_id: id, verdict: "accept" }, deps.store, reviewer);
  assert.equal(deps.store.loadReviews(id)[0]!.actor, "alice");
});

test("tools check the permission before running; the agent cannot loop and has a run quota", async () => {
  const deps = mockDeps();
  const agent = actorFor(RBAC, AGENT_PRINCIPAL);
  const env = { store: deps.store, actor: agent, runDeps: () => deps };
  const viewerEnv = { ...env, actor: actorFor(RBAC, "mallory") };

  const denied = await runTool(findTool("review_idea")!, { idea_id: "x:0", verdict: "accept" }, viewerEnv);
  assert.ok(!denied.ok && denied.result.error.code === "forbidden");
  assert.ok((await runTool(findTool("search_ideas")!, {}, viewerEnv)).ok);

  assert.ok((await runTool(findTool("brainstorm")!, {}, env)).ok);
  assert.ok((await runTool(findTool("brainstorm")!, {}, env)).ok);
  const third = await runTool(findTool("brainstorm")!, {}, env);
  assert.ok(!third.ok && third.result.error.code === "quota_exceeded");
  // 既存 run_id の再利用はモデルを呼ばないので上限に数えない
  const reused = await runTool(findTool("brainstorm")!, { run_id: deps.store.loadRuns()[0]!.run_id }, env);
  assert.ok(reused.ok);

  await assert.rejects(brainstormLoop({ runs: 1 }, deps, agent, { budget: new CallBudget(null) }), (e) => code(e) === "forbidden");
  await brainstormLoop({ runs: 1 }, deps, ADMIN, { budget: new CallBudget(null) });
});

test("CLI: a principal without the loop permission gets exit code 4 and can still run", () => {
  const data = mkdtempSync(join(tmpdir(), "brainstorm-rbac-"));
  const cli = (args: string[], principal: string) =>
    spawnSync(process.execPath, [join(ROOT, "src/cli.ts"), ...args, "--data", data], { encoding: "utf8", env: { ...process.env, BRAINSTORM_PRINCIPAL: principal } });
  // 同梱の rbac.yaml で agent は operator（loop 権限なし、run 権限あり）
  const denied = cli(["loop", "--runs", "1", "--mock", "--offline", "--json"], "agent");
  assert.equal(denied.status, 4, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).error.code, "forbidden");
  const ok = cli(["run", "--mock", "--offline", "--json"], "agent");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).schema, "brainstorm.run.v1");
});
