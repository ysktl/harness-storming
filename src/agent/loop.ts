/**
 * 量産（loop）のユースケース。run を並行に回し続け、停止条件のどれかで止めて集計を返す。
 * 設計: docs/security-throughput-plan.md S5
 */
import { randomUUID } from "node:crypto";
import type { CallBudget } from "../adapters/ratelimit.ts";
import { runLoop } from "../harness/loop.ts";
import { type RunDeps, RunFailedError, type RunResult, runBrainstorm } from "../harness/runner.ts";
import type { RunRecord } from "../harness/types.ts";
import { InFlightIndex } from "../layers/repulsion.ts";
import { type Actor, authorize, checkRunQuota } from "./authz.ts";
import { AgentError, type AgentLoopResult, SCHEMAS, toWarnings } from "./contract.ts";
import { asParams, feedPolicy, optNumber, parseRequestBasics, type RequestBasics } from "./request.ts";

export const LOOP_PARAMS = ["theme", "constraints", "audience", "offline", "runs", "duration_ms", "concurrency"] as const;

export type LoopRequest = RequestBasics & {
  runs: number | null;
  durationMs: number | null;
  concurrency: number;
};

const DEFAULT_LOOP_RUNS = 10;

export function parseLoopRequest(raw: unknown, defaultConcurrency: number): LoopRequest {
  const p = asParams(raw, LOOP_PARAMS);
  const runs = optNumber(p, "runs", 1, 10_000, true) ?? null;
  const durationMs = optNumber(p, "duration_ms", 1000, 7 * 24 * 3_600_000, true) ?? null;
  return {
    ...parseRequestBasics(p),
    // 止める条件が何も無ければ既定の run 数で止める（予算も効く）。
    runs: runs ?? (durationMs === null ? DEFAULT_LOOP_RUNS : null),
    durationMs,
    concurrency: optNumber(p, "concurrency", 1, 32, true) ?? defaultConcurrency,
  };
}

export type LoopExtras = {
  /** deps.llm が数えている予算。尽きたら新しい run を始めない。 */
  budget: CallBudget;
  /** 中断ではなく「新しい run を始めない」合図（1 回目の Ctrl-C）。 */
  stopSignal?: AbortSignal;
  onRunDone?: (summary: { n: number; run_id: string; ok: boolean; generated: number; selected: number; message?: string }) => void;
};

/** run を並行に回し続け、停止条件のどれかに当たったら集計を返す。loop 権限が必要。 */
export async function brainstormLoop(raw: unknown, deps: RunDeps, actor: Actor, extras: LoopExtras): Promise<AgentLoopResult> {
  authorize(actor, "loop");
  const req = parseLoopRequest(raw, deps.config.harness.loop.concurrency);
  const now = deps.now ?? (() => new Date());
  const loopId = randomUUID().slice(0, 8);
  const runIdOf = (n: number) => `${loopId}-${String(n + 1).padStart(3, "0")}`;
  const runDeps: RunDeps = { ...feedPolicy(deps, req.offline), sharedIndex: new InFlightIndex() };
  const records: RunRecord[] = [];
  let ok = 0;
  let failed = 0;

  const outcome = await runLoop(
    {
      runs: req.runs,
      durationMs: req.durationMs,
      concurrency: req.concurrency,
      maxConsecutiveFailures: deps.config.harness.loop.max_consecutive_failures,
    },
    {
      runOne: async (n): Promise<RunResult> => {
        const runId = runIdOf(n);
        try {
          const res = await runBrainstorm({ runId, theme: req.theme, constraints: req.constraints, audience: req.audience, actor: actor.id }, runDeps);
          records.push(res.record);
          ok++;
          extras.onRunDone?.({ n, run_id: runId, ok: true, generated: res.record.ideas.length, selected: selectedCount(res.record) });
          return res;
        } catch (e) {
          if (e instanceof RunFailedError) records.push(e.record);
          failed++;
          extras.onRunDone?.({ n, run_id: runId, ok: false, generated: 0, selected: 0, message: e instanceof Error ? e.message : String(e) });
          throw e;
        }
      },
      beforeRun: () => {
        if (extras.budget.exhausted) return "budget";
        try {
          checkRunQuota(actor, deps.store.loadRuns(), now());
        } catch (e) {
          if (e instanceof AgentError && e.code === "quota_exceeded") return "quota";
          throw e;
        }
        return null;
      },
      exhausted: () => extras.budget.exhausted,
      ...(extras.stopSignal ? { stopSignal: extras.stopSignal } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
    },
  );

  const ideas = records.flatMap((r) => r.ideas);
  const errors = records.flatMap((r) => r.errors);
  const generated = ideas.length;
  return {
    schema: SCHEMAS.loop,
    loop_id: loopId,
    stopped_by: outcome.stoppedBy,
    elapsed_ms: outcome.elapsedMs,
    runs: { ok, failed, run_ids: records.map((r) => r.run_id) },
    ideas: {
      generated,
      passed_gate: ideas.filter((i) => i.reject_reason !== "similarity").length,
      selected: ideas.filter((i) => i.reject_reason === null).length,
      per_minute: outcome.elapsedMs > 0 ? Math.round((generated / (outcome.elapsedMs / 60_000)) * 10) / 10 : 0,
    },
    model_calls: extras.budget.used,
    model_failures: errors.filter((e) => e.model !== undefined).length,
    warnings: toWarnings(errors).slice(0, 20),
    next_steps: [
      "Use triage to sort the selected (pending) ideas",
      "Use report to compare them side by side in HTML",
      "Running loop again with the same conditions also repels this loop's ideas",
    ],
  };
}

function selectedCount(record: RunRecord): number {
  return record.ideas.filter((i) => i.reject_reason === null).length;
}
