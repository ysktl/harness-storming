import type { Stage } from "../harness/state.ts";

/** 段階の番号と表示名。gate は生成の一部、critic は生成の追加段階として数える。 */
const STEPS: Record<Stage, { n: number; label: string }> = {
  seed: { n: 1, label: "seed" },
  facet: { n: 2, label: "axes" },
  generate: { n: 3, label: "generate" },
  gate: { n: 3, label: "generate" },
  critic: { n: 3, label: "re-diverge" },
  evaluate: { n: 4, label: "evaluate" },
  store: { n: 5, label: "store" },
};
const TOTAL = 5;

function elapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * 進捗を 1 行で書く関数を返す。pretty なら `[3/5 generate] … (1:42)`、そうでなければ従来の `[generate] …`。
 * 長い行（シード一覧など）は pretty のとき切り詰める。
 */
export function progressPrinter(write: (line: string) => void, pretty: boolean, now: () => number = Date.now): (stage: Stage, msg: string) => void {
  const start = now();
  return (stage, msg) => {
    if (!pretty) return write(`[${stage}] ${msg}\n`);
    const step = STEPS[stage];
    const text = msg.length > 100 ? `${msg.slice(0, 99)}…` : msg;
    write(`[${step.n}/${TOTAL} ${step.label}] ${text}  (${elapsed(now() - start)})\n`);
  };
}

/**
 * 進捗が intervalMs のあいだ途切れたら「応答待ち」を書く。遅いモデルを待つ間も止まっていないと分かるように。
 * stop() でタイマーを止める（呼ばないとプロセスが終わらない）。
 */
export function withHeartbeat(
  progress: (stage: Stage, msg: string) => void,
  intervalMs: number,
  now: () => number = Date.now,
): { progress: (stage: Stage, msg: string) => void; stop: () => void } {
  let stage: Stage = "seed";
  let last = now();
  let quietSince = last;
  const wrapped = (s: Stage, msg: string) => {
    stage = s;
    last = quietSince = now();
    progress(s, msg);
  };
  const timer = setInterval(() => {
    if (now() - last < intervalMs) return;
    last = now();
    progress(stage, `still waiting for the model (${Math.round((last - quietSince) / 1000)}s since the last update)`);
  }, Math.min(intervalMs, 5000));
  timer.unref();
  return { progress: wrapped, stop: () => clearInterval(timer) };
}
