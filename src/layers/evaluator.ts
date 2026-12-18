import type { HarnessConfig, Idea, LlmClient, LlmOptions, Scores } from "../harness/types.ts";
import { extractJsonArray, renderPrompt } from "./generator.ts";
import { maxSimilarity } from "./repulsion.ts";

/** 「時間」「心理的コスト」「時間・金銭」のような分類名だけの値。どのコストかを言っていないので、無いものとみなす。 */
const CATEGORY_ONLY = /^(?:(?:時間|金銭|お金|費用|経済|心理|精神|手間|労力|身体|体力)(?:的)?(?:な)?(?:コスト|負担|費用)?[・、,／/\s]*)+$|^(?:コスト|負担|ゼロ|なし|無し)$/;

/**
 * 成立条件の最小スキーマ（固定・設定で無効化不可）:
 * 「誰の・どのコストを・どう減らすか」が揃っていない案は評価前に棄却する。
 */
export function checkViability(idea: Idea): { ok: true } | { ok: false; missing: string[] } {
  const missing = (["who", "cost", "how"] as const).filter((k) => idea[k].trim().length < 2 || (k === "cost" && CATEGORY_ONLY.test(idea[k].trim())));
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

export type Candidate = {
  id: string;
  idea: Idea;
  vector: number[];
  maxSimilarity: number;
};

export type RawScore = { novelty: number; feasibility: number; impact: number };

function clamp01(v: unknown): number {
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}

/** Scorer。モデルが採点し損ねた案は 0 点（選ばれない）にする。 */
export async function scoreIdeas(
  llm: LlmClient,
  model: string,
  candidates: readonly Candidate[],
  constraint: string,
  opts: LlmOptions,
): Promise<Map<string, RawScore>> {
  if (candidates.length === 0) return new Map();
  const ideas = candidates
    .map((c) => JSON.stringify({ id: c.id, title: c.idea.title, summary: c.idea.summary, mechanism: c.idea.mechanism, who: c.idea.who, cost: c.idea.cost, how: c.idea.how }))
    .join("\n");
  const out = await llm.complete(model, renderPrompt("evaluate", { ideas, constraint }), { ...opts, temperature: 0.2 });
  const scores = new Map<string, RawScore>();
  for (const row of extractJsonArray(out)) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id : String(r.id ?? "");
    if (!candidates.some((c) => c.id === id)) continue;
    scores.set(id, { novelty: clamp01(r.novelty), feasibility: clamp01(r.feasibility), impact: clamp01(r.impact) });
  }
  return scores;
}

/** novelty は LLM 評価と履歴からの距離（1 - 最大類似度）の平均。 */
export function combineScores(raw: RawScore | undefined, maxSim: number, weights: HarnessConfig["selection"]["weights"]): Scores {
  const r = raw ?? { novelty: 0, feasibility: 0, impact: 0 };
  const novelty = (r.novelty + (1 - maxSim)) / 2;
  const wsum = weights.novelty + weights.feasibility + weights.impact || 1;
  const total = (weights.novelty * novelty + weights.feasibility * r.feasibility + weights.impact * r.impact) / wsum;
  return { novelty, feasibility: r.feasibility, impact: r.impact, total };
}

export type Scored = Candidate & { scores: Scores };
export type Selection = { top: Scored[]; wildcards: Scored[]; rest: Scored[] };

/**
 * total 上位 top_k を選び、残りから wildcard を選ぶ。
 * wildcard は「novelty が高く、選出済み案から遠い」ものを優先する:
 *   key = novelty - maxSim(選出済み)。同点は id 順。
 */
export function rankWithWildcard(scored: readonly Scored[], topK: number, wildcards: number): Selection {
  const byTotal = [...scored].sort((a, b) => b.scores.total - a.scores.total || a.id.localeCompare(b.id));
  const top = byTotal.slice(0, topK);
  let rest = byTotal.slice(topK);
  const wild: Scored[] = [];
  for (let i = 0; i < wildcards && rest.length > 0; i++) {
    const chosen = [...top, ...wild].map((s) => s.vector);
    const key = (s: Scored) => s.scores.novelty - maxSimilarity(s.vector, chosen);
    const best = [...rest].sort((a, b) => key(b) - key(a) || a.id.localeCompare(b.id))[0]!;
    wild.push(best);
    rest = rest.filter((s) => s !== best);
  }
  return { top, wildcards: wild, rest };
}
