import type { Stage } from "../harness/state.ts";

/** 段階の番号と表示名。gate は生成の一部、critic は生成の追加段階として数える。 */
const STEPS: Record<Stage, { n: number; label: string }> = {
  seed: { n: 1, label: "シード" },
  facet: { n: 2, label: "発散軸" },
  generate: { n: 3, label: "生成" },
  gate: { n: 3, label: "生成" },
  critic: { n: 3, label: "再発散" },
  evaluate: { n: 4, label: "評価" },
  store: { n: 5, label: "保存" },
};
const TOTAL = 5;

function elapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * 進捗を 1 行で書く関数を返す。pretty なら `[3/5 生成] … (1:42)`、そうでなければ従来の `[generate] …`。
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
