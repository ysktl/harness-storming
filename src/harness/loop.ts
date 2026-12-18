import type { LoopStopReason } from "../agent/contract.ts";
import type { RunResult } from "./runner.ts";

export type LoopPlan = {
  /** null なら回数で止めない。 */
  runs: number | null;
  /** null なら時間で止めない。 */
  durationMs: number | null;
  concurrency: number;
  maxConsecutiveFailures: number;
};

export type LoopHooks = {
  /** n 番目（0 始まり）の run を回す。失敗なら投げる。 */
  runOne: (n: number) => Promise<RunResult>;
  /** 新しい run を始める前に呼ぶ。止める理由を返せば止める。 */
  beforeRun?: () => LoopStopReason | null;
  /** 予算が尽きたか。run の失敗が予算切れによるものかを見分ける。 */
  exhausted?: () => boolean;
  /** 新しい run を始めない合図（実行中の run は待つ）。 */
  stopSignal?: AbortSignal;
  /** 中断の合図。 */
  signal?: AbortSignal;
  now?: () => number;
};

export type LoopOutcome = { stoppedBy: LoopStopReason; elapsedMs: number; started: number };

/**
 * concurrency 個のワーカーが run を順に取り合う。停止条件は回数・時間・予算・連続失敗・合図。
 * 止めると決めたら新しい run を始めず、実行中の run が終わるのを待って返す。
 */
export async function runLoop(plan: LoopPlan, hooks: LoopHooks): Promise<LoopOutcome> {
  const now = hooks.now ?? Date.now;
  const startedAt = now();
  let next = 0;
  let consecutiveFailures = 0;
  let stop: LoopStopReason | null = null;

  const shouldStop = (): LoopStopReason | null => {
    if (stop) return stop;
    if (hooks.signal?.aborted) return "aborted";
    if (hooks.stopSignal?.aborted) return "stopped";
    if (plan.runs !== null && next >= plan.runs) return "runs";
    if (plan.durationMs !== null && now() - startedAt >= plan.durationMs) return "duration";
    return hooks.beforeRun?.() ?? null;
  };

  const worker = async () => {
    for (;;) {
      const reason = shouldStop();
      if (reason) {
        stop ??= reason;
        return;
      }
      const n = next++;
      try {
        await hooks.runOne(n);
        consecutiveFailures = 0;
      } catch {
        if (hooks.signal?.aborted) stop ??= "aborted";
        else if (hooks.exhausted?.()) stop ??= "budget";
        else if (++consecutiveFailures >= plan.maxConsecutiveFailures) stop ??= "failures";
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, plan.concurrency) }, worker));
  return { stoppedBy: stop ?? "runs", elapsedMs: now() - startedAt, started: next };
}
