export type FacetAxis = "target" | "intervention" | "constraint" | "operator";
export const FACET_AXES: readonly FacetAxis[] = ["target", "intervention", "constraint", "operator"];

export type WeightedValue = { value: string; weight: number };
export type FacetsConfig = Record<FacetAxis, WeightedValue[]>;

export type SeedSource =
  | { id: string; kind: "list"; weight: number; items: string[] }
  | { id: string; kind: "tuple"; weight: number; dimensions: Record<string, string[]> }
  | { id: string; kind: "rss"; weight: number; url: string };

export type SeedsConfig = {
  sample_k: number;
  min_live_seeds: number;
  fetch_timeout_ms: number;
  sources: SeedSource[];
};

export type HarnessConfig = {
  generator_models: string[];
  critic_model: string;
  scorer_model: string;
  temperature: number;
  max_tokens: number;
  ideas_per_model: number;
  llm_retries: number;
  llm_timeout_ms: number;
  similarity_threshold: number;
  history_window: number;
  min_candidates: number;
  critic_rounds: number;
  clusters: { threshold: number; min_size: number; top_m: number };
  static_anti_patterns: string[];
  selection: {
    top_k: number;
    wildcards: number;
    weights: { novelty: number; feasibility: number; impact: number };
    /** 候補が top_k 以下（全件が選ばれる）なら採点の呼び出しを省く。 */
    skip_scoring_when_all_selected: boolean;
    /** 採点の前に、発散軸の制約を破る案をモデルに見つけさせて落とす。 */
    check_constraint: boolean;
  };
  embedding: { provider: EmbeddingProvider; model: string; dims: number };
  /** `ollama/` で始まるモデルの呼び先。think: null ならモデル既定（送らない）。 */
  ollama: { base_url: string; num_ctx: number; keep_alive: string; think: boolean | null };
  routing: { fallback_models: string[]; cooldown_ms: Record<FailureKind, number> };
  rate_limits: { max_wait_ms: number; providers: Record<string, RateLimitRule> & { default: RateLimitRule } };
  loop: { concurrency: number; max_consecutive_failures: number; max_calls: number };
  data_dir: string;
};

export type EmbeddingProvider = "hash" | "openrouter" | "ollama";
export const EMBEDDING_PROVIDERS: readonly EmbeddingProvider[] = ["hash", "openrouter", "ollama"];

/** モデル呼び出しの失敗の種類。種類ごとにそのモデルを冷却する時間が決まる。 */
export type FailureKind = "rate_limited" | "exhausted" | "unavailable" | "transient";
export const FAILURE_KINDS: readonly FailureKind[] = ["rate_limited", "exhausted", "unavailable", "transient"];

export type RateLimitRule = { rpm: number; concurrency: number };

export type Permission = "read" | "report" | "review" | "run" | "loop";
export const PERMISSIONS: readonly Permission[] = ["read", "report", "review", "run", "loop"];

export type PrincipalPolicy = { role: string; max_runs_per_hour: number | null };
export type RbacConfig = {
  roles: Record<string, Permission[]>;
  principals: Record<string, PrincipalPolicy>;
  /** principals に無い名前に使う。 */
  default: PrincipalPolicy;
};

export type Config = { harness: HarnessConfig; facets: FacetsConfig; seeds: SeedsConfig; rbac: RbacConfig };

export type Seed = { source: string; kind: SeedSource["kind"]; text: string };

export type FacetDraw = Record<FacetAxis, string> & { anti_patterns: string[] };

/** 構造化済みアイデア。who/cost/how は成立条件の最小スキーマ。 */
export type Idea = {
  title: string;
  summary: string;
  mechanism: string;
  who: string;
  cost: string;
  how: string;
  tags: string[];
};

export type Scores = { novelty: number; feasibility: number; impact: number; total: number };

export type IdeaStatus = "pending" | "accepted" | "rejected";
export type RejectReason = "similarity" | "viability" | "constraint" | "not_selected";

export type IdeaRecord = {
  idea_id: string;
  model: string;
  idea: Idea;
  /** 履歴（過去の run）との最大類似度。同じ run の中の重複で棄却した案では、これより高い類似度で落ちている。 */
  max_similarity: number;
  /** reject_reason が constraint のとき、案のどこが発散軸の制約を破るか（制約チェックのモデルの答え）。 */
  constraint_violation?: string;
  scores: Scores | null;
  is_wildcard: boolean;
  status: IdeaStatus;
  reject_reason: RejectReason | null;
};

export type RunError = { stage: string; model?: string; message: string };

export type RunRecord = {
  type: "run";
  run_id: string;
  ts: string;
  theme: string | null;
  /** 依頼者のハード条件。この項目が追加される前の履歴には無い。 */
  constraints?: string[];
  /** 想定利用者。この項目が追加される前の履歴には無い。 */
  audience?: string | null;
  seeds: Seed[];
  facets: FacetDraw;
  config_digest: string;
  ideas: IdeaRecord[];
  errors: RunError[];
  /** 実行した principal。この項目が追加される前の履歴には無い。 */
  actor?: string;
};

export type ReviewRecord = {
  type: "review";
  idea_id: string;
  status: "accepted" | "rejected";
  /** 任意の短い理由。この項目が追加される前の履歴には無い。 */
  reason?: string;
  ts: string;
  /** 採否を記録した principal。この項目が追加される前の履歴には無い。 */
  actor?: string;
};

export type HistoryEvent = RunRecord | ReviewRecord;

export type VectorEntry = { idea_id: string; embedder: string; vector: number[] };

export type Cluster = { label: string; size: number; idea_ids: string[] };
export type ClusterCache = { embedder: string; built_at: string; clusters: Cluster[] };

export type FacetStats = Record<string, { trials: number; reward: number }>;

export type ChatPrompt = { system: string; user: string };
/** モデル切替の通知。failed は失敗して冷却に入ったモデル、served は実際に応答したモデル。 */
export type LlmEvent =
  | { kind: "failed"; model: string; failure: FailureKind; cooldownMs: number; message: string }
  | { kind: "served"; requested: string; model: string };

export type LlmOptions = {
  temperature: number;
  maxTokens: number;
  signal?: AbortSignal;
  onEvent?: (event: LlmEvent) => void;
  /** この呼び出しだけ思考を有効・無効にする（ollama のみ。設定の ollama.think が null なら送らない）。 */
  think?: boolean;
};

export interface LlmClient {
  complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string>;
}

export interface Embedder {
  /** 比較可能性の単位。異なる id のベクトル同士は比較しない。 */
  readonly id: string;
  /** L2 正規化したベクトルを返す（類似度は内積で計算する）。 */
  embed(texts: string[]): Promise<number[][]>;
}
