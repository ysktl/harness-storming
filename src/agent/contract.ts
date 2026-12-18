/**
 * エージェント向けの結果契約。pi ツール・CLI `--json`・将来の MCP アダプタが同じ形を返す。
 * 互換性を壊す変更をしたら、該当する `schema` の末尾の版番号を上げる。
 */
import type { FacetDraw, IdeaRecord, IdeaStatus, RejectReason, RunError, RunRecord, Seed } from "../harness/types.ts";

export const SCHEMAS = {
  run: "brainstorm.run.v1",
  search: "brainstorm.search.v1",
  idea: "brainstorm.idea.v1",
  review: "brainstorm.review.v1",
  error: "brainstorm.error.v1",
  loop: "brainstorm.loop.v1",
} as const;

export type ErrorCode =
  | "invalid_input" // 型・値の誤り。入力を直して再試行する
  | "unsupported_option" // 認識しているが、この版では扱えない条件
  | "not_found" // idea_id / run_id が履歴に無い
  | "run_id_conflict" // 既存 run_id を別の条件で再利用しようとした
  | "run_failed" // すべての生成モデルが失敗した（記録は残る）
  | "aborted" // キャンセルされた
  | "forbidden" // principal の役割にその権限が無い（config/rbac.yaml）
  | "quota_exceeded" // principal の直近 1 時間の run 数が上限に達した
  | "environment"; // 実行環境の問題（データディレクトリに書けない、pi が無い）。設定や環境を直して再実行する

export class AgentError extends Error {
  readonly code: ErrorCode;
  readonly field: string | undefined;
  readonly details: unknown;
  constructor(code: ErrorCode, message: string, opts: { field?: string; details?: unknown } = {}) {
    super(message);
    this.code = code;
    this.field = opts.field;
    this.details = opts.details;
  }
}

export type AgentErrorResult = {
  schema: typeof SCHEMAS.error;
  error: { code: ErrorCode; message: string; field?: string; details?: unknown };
};

export function toErrorResult(e: AgentError): AgentErrorResult {
  return {
    schema: SCHEMAS.error,
    error: { code: e.code, message: e.message, ...(e.field ? { field: e.field } : {}), ...(e.details !== undefined ? { details: e.details } : {}) },
  };
}

/** 採点はモデルによる推定値であり事実ではない（0〜1）。 */
export type EstimatedScores = { total: number; novelty: number; feasibility: number; impact: number };

/** 候補本文（content）と評価根拠（evaluation）を分けて返す。 */
export type AgentIdea = {
  idea_id: string;
  run_id: string;
  status: IdeaStatus;
  content: { title: string; summary: string; mechanism: string; who: string; cost: string; how: string; tags: string[] };
  evaluation: {
    generated_by: string;
    estimated_scores: EstimatedScores | null;
    max_similarity_to_history: number;
    is_wildcard: boolean;
    reject_reason: RejectReason | null;
    /** reject_reason が constraint のとき、案のどこが発散軸の制約を破るか。 */
    constraint_violation: string | null;
  };
};

export type AgentWarning = { stage: string; model?: string; message: string };

export type AgentRunResult = {
  schema: typeof SCHEMAS.run;
  run_id: string;
  run_ts: string;
  /** true なら既存 run を返しただけで、モデル呼び出しも履歴追加もしていない。 */
  reused: boolean;
  request: { theme: string | null; constraints: string[]; audience: string | null };
  seeds: Seed[];
  facets: Omit<FacetDraw, "anti_patterns">;
  counts: { generated: number; repelled: number; not_viable: number; breaks_constraint: number; scored: number; selected: number };
  selected: AgentIdea[];
  warnings: AgentWarning[];
  next_steps: string[];
};

export type AgentIdeaSummary = {
  idea_id: string;
  run_id: string;
  run_ts: string;
  theme: string | null;
  title: string;
  summary: string;
  tags: string[];
  status: IdeaStatus;
  is_wildcard: boolean;
  reject_reason: RejectReason | null;
  estimated_total: number | null;
};

export type AgentSearchResult = {
  schema: typeof SCHEMAS.search;
  total: number;
  items: AgentIdeaSummary[];
  /** 次ページ用。null なら最後のページ。 */
  next_cursor: string | null;
};

export type AgentReview = { status: "accepted" | "rejected"; reason: string | null; ts: string };

export type AgentIdeaDetail = {
  schema: typeof SCHEMAS.idea;
  idea: AgentIdea;
  provenance: {
    run_ts: string;
    theme: string | null;
    constraints: string[];
    audience: string | null;
    seeds: Seed[];
    facets: FacetDraw;
    config_digest: string;
    /** 実行した principal。記録が無い古い run は null。 */
    actor: string | null;
  };
  reviews: AgentReview[];
};

export type AgentReviewResult = {
  schema: typeof SCHEMAS.review;
  idea_id: string;
  title: string;
  previous_status: IdeaStatus;
  status: "accepted" | "rejected";
  reason: string | null;
};

const round = (x: number) => Math.round(x * 1e4) / 1e4;

export function toAgentIdea(runId: string, i: IdeaRecord): AgentIdea {
  const s = i.scores;
  return {
    idea_id: i.idea_id,
    run_id: runId,
    status: i.status,
    content: { ...i.idea, tags: [...i.idea.tags] },
    evaluation: {
      generated_by: i.model,
      estimated_scores: s ? { total: round(s.total), novelty: round(s.novelty), feasibility: round(s.feasibility), impact: round(s.impact) } : null,
      max_similarity_to_history: i.max_similarity,
      is_wildcard: i.is_wildcard,
      reject_reason: i.reject_reason,
      constraint_violation: i.constraint_violation ?? null,
    },
  };
}

export function toAgentSummary(run: RunRecord, i: IdeaRecord): AgentIdeaSummary {
  return {
    idea_id: i.idea_id,
    run_id: run.run_id,
    run_ts: run.ts,
    theme: run.theme,
    title: i.idea.title,
    summary: i.idea.summary,
    tags: [...i.idea.tags],
    status: i.status,
    is_wildcard: i.is_wildcard,
    reject_reason: i.reject_reason,
    estimated_total: i.scores ? round(i.scores.total) : null,
  };
}

export function toWarnings(errors: readonly RunError[]): AgentWarning[] {
  return errors.map((e) => ({ stage: e.stage, ...(e.model ? { model: e.model } : {}), message: e.message }));
}

/** 選出案 = パイプラインで棄却されなかった案（人手レビュー後も reject_reason は null のまま）。 */
export function selectedIdeas(record: RunRecord): IdeaRecord[] {
  return record.ideas.filter((i) => i.reject_reason === null);
}

export function toAgentRunResult(record: RunRecord, reused: boolean): AgentRunResult {
  const selected = selectedIdeas(record);
  const { anti_patterns: _omit, ...facets } = record.facets;
  return {
    schema: SCHEMAS.run,
    run_id: record.run_id,
    run_ts: record.ts,
    reused,
    request: { theme: record.theme, constraints: record.constraints ?? [], audience: record.audience ?? null },
    seeds: record.seeds,
    facets,
    counts: {
      generated: record.ideas.length,
      repelled: record.ideas.filter((i) => i.reject_reason === "similarity").length,
      not_viable: record.ideas.filter((i) => i.reject_reason === "viability").length,
      breaks_constraint: record.ideas.filter((i) => i.reject_reason === "constraint").length,
      scored: record.ideas.filter((i) => i.scores !== null).length,
      selected: selected.length,
    },
    selected: selected.map((i) => toAgentIdea(record.run_id, i)),
    warnings: toWarnings(record.errors),
    next_steps: [
      "Use get_idea to check an idea's provenance (seeds, divergence axes, scores)",
      "Use review_idea to record a human verdict (accept influences axis selection in later runs)",
      "Calling with the same run_id returns the saved result; omit run_id when you need new ideas",
    ],
  };
}

export type LoopStopReason = "runs" | "duration" | "budget" | "failures" | "quota" | "stopped" | "aborted";

export type AgentLoopResult = {
  schema: typeof SCHEMAS.loop;
  loop_id: string;
  stopped_by: LoopStopReason;
  elapsed_ms: number;
  runs: { ok: number; failed: number; run_ids: string[] };
  ideas: { generated: number; passed_gate: number; selected: number; per_minute: number };
  model_calls: number;
  model_failures: number;
  warnings: AgentWarning[];
  next_steps: string[];
};
