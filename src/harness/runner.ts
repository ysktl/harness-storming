import { randomUUID } from "node:crypto";
import { applyReward, sampleFacets } from "../layers/facet_sampler.ts";
import { criticDiverge, type DivergeContext, generateIdeas } from "../layers/generator.ts";
import { type Candidate, checkViability, combineScores, rankWithWildcard, type Scored, scoreIdeas } from "../layers/evaluator.ts";
import { embeddingText, gate, saturatedClusters } from "../layers/repulsion.ts";
import { type FeedFetcher, sampleSeeds } from "../layers/seed_sampler.ts";
import type { HistoryStore } from "../storage/history.ts";
import { configDigest } from "./config.ts";
import { Rng } from "./rng.ts";
import { type Progress, RunState, withRetry } from "./state.ts";
import type { ClusterCache, Config, Embedder, Idea, IdeaRecord, LlmClient, LlmOptions, RejectReason, RunRecord, Seed } from "./types.ts";

export type RunOptions = {
  runId?: string;
  theme?: string | null;
  /** 依頼者のハード条件。生成プロンプトに必須条件として渡す。 */
  constraints?: string[];
  /** 想定利用者。生成プロンプトに渡す。 */
  audience?: string | null;
  /** 監査・再実行用: ログに残ったシードをそのまま使う（外部取得しない）。 */
  replaySeeds?: Seed[];
  /** 実行した principal。履歴に残す。 */
  actor?: string;
};

export type RunDeps = {
  config: Config;
  llm: LlmClient;
  embedder: Embedder;
  store: HistoryStore;
  /** undefined ならオフライン（rss シードを使わない）。 */
  fetchFeed?: FeedFetcher;
  onProgress?: Progress;
  signal?: AbortSignal;
  now?: () => Date;
  retryDelayMs?: number;
  /**
   * 並行して走る run 同士で共有する索引。類似度ゲートを通った案のベクトルをここへ足し、
   * 後から来た案はこれとも比べる（履歴ファイルにまだ書かれていない他 run の案を反発させるため）。
   */
  sharedIndex?: number[][];
};

export type RunResult = { record: RunRecord; selected: IdeaRecord[] };

export class RunFailedError extends Error {
  readonly record: RunRecord;
  constructor(message: string, record: RunRecord) {
    super(message);
    this.record = record;
  }
}

type PoolEntry = {
  model: string;
  idea: Idea;
  vector: number[];
  maxSimilarity: number;
  reject: RejectReason | null;
};

/** 履歴全体から飽和クラスタを再計算してキャッシュする。 */
export function refreshClusters(store: HistoryStore, embedder: Embedder, config: Config, now = new Date()): ClusterCache {
  const vectors = new Map(store.loadVectors(embedder.id).map((v) => [v.idea_id, v.vector]));
  const points = store
    .loadRuns()
    .flatMap((r) => r.ideas)
    .flatMap((i) => {
      const vector = vectors.get(i.idea_id);
      return vector ? [{ idea_id: i.idea_id, vector, title: i.idea.title, tags: i.idea.tags }] : [];
    });
  const { threshold, min_size } = config.harness.clusters;
  const cache = { embedder: embedder.id, built_at: now.toISOString(), clusters: saturatedClusters(points, threshold, min_size) };
  store.saveClusters(cache);
  return cache;
}

export async function runBrainstorm(opts: RunOptions, deps: RunDeps): Promise<RunResult> {
  const { config, llm, embedder, store } = deps;
  const h = config.harness;
  const now = deps.now ?? (() => new Date());
  const runId = opts.runId ?? randomUUID();
  const rng = new Rng(runId);
  const state = new RunState(runId, deps.onProgress);
  const llmOpts: LlmOptions = { temperature: h.temperature, maxTokens: h.max_tokens, ...(deps.signal ? { signal: deps.signal } : {}) };
  const retry = <T>(fn: () => Promise<T>) =>
    withRetry(fn, { retries: h.llm_retries, ...(deps.retryDelayMs !== undefined ? { baseDelayMs: deps.retryDelayMs } : {}), ...(deps.signal ? { signal: deps.signal } : {}) });

  // 1. 外部シード層
  state.enter("seed");
  const seeds =
    opts.replaySeeds ??
    (await sampleSeeds(rng.fork("seeds"), config.seeds, {
      ...(deps.fetchFeed ? { fetchFeed: deps.fetchFeed } : {}),
      onWarning: (m) => state.log(m),
    }));
  state.log(seeds.map((s) => `[${s.source}] ${s.text}`).join(" | "));

  // 2. 空間分割層
  state.enter("facet");
  const clusters = store.loadClusters(embedder.id) ?? refreshClusters(store, embedder, config, now());
  const antiPatterns = [...new Set([...h.static_anti_patterns, ...clusters.clusters.slice(0, h.clusters.top_m).map((c) => c.label)])];
  const facets = sampleFacets(rng.fork("facets"), config.facets, store.loadStats(), antiPatterns);
  state.log(`target=${facets.target} / intervention=${facets.intervention} / constraint=${facets.constraint} / operator=${facets.operator}`);

  const constraints = opts.constraints ?? [];
  const audience = opts.audience ?? null;
  const ctx: DivergeContext = { theme: opts.theme ?? null, constraints, audience, seeds, facets, n: h.ideas_per_model };
  const historyIndex = store.loadVectors(embedder.id, h.history_window).map((v) => v.vector);
  const shared = deps.sharedIndex;
  const pool: PoolEntry[] = [];
  const passedVectors = () => pool.filter((p) => p.reject === null).map((p) => p.vector);

  /**
   * 1 回の生成呼び出し用のオプション。モデル切替があれば失敗を記録し、実際に応答したモデルを返す。
   * 呼び出しごとに作るので、並列に呼んでも取り違えない。
   */
  const tracked = (model: string) => {
    const served = { model };
    const opts: LlmOptions = {
      ...llmOpts,
      onEvent: (e) => {
        if (e.kind === "failed") state.recordError(new Error(`${e.failure}, cooling ${Math.round(e.cooldownMs / 1000)}s: ${e.message}`), e.model);
        else served.model = e.model;
      },
    };
    return { opts, served };
  };

  // 3. 生成・反発層
  const admit = async (model: string, ideas: Idea[]) => {
    const vectors = await embedder.embed(ideas.map(embeddingText));
    // embed の後は同期的に比べて足すので、並行 run が間に割り込まない。
    const index = shared ? [...historyIndex, ...shared] : historyIndex;
    const gated = gate(ideas.map((idea, i) => ({ item: idea, vector: vectors[i]! })), index, h.similarity_threshold, passedVectors());
    for (const g of gated) {
      const reject: RejectReason | null = !g.passed ? "similarity" : checkViability(g.item).ok ? null : "viability";
      pool.push({ model, idea: g.item, vector: g.vector, maxSimilarity: g.maxSimilarity, reject });
      if (g.passed) shared?.push(g.vector);
    }
    const passed = gated.filter((g) => g.passed).length;
    state.log(`[${model}] ${ideas.length} ideas, ${passed} passed similarity gate`);
  };

  // 生成モデルは並列に呼び、類似度ゲートは設定の順に通す（結果が完了順に依存しない）。
  state.enter("generate");
  const generated = await Promise.allSettled(
    h.generator_models.map(async (model) => {
      const t = tracked(model);
      const { ideas } = await retry(() => generateIdeas(llm, model, ctx, t.opts));
      return { model: t.served.model, ideas };
    }),
  );
  let generatedAny = false;
  for (const [i, g] of generated.entries()) {
    if (g.status === "rejected") {
      state.recordError(g.reason, h.generator_models[i]);
      continue;
    }
    generatedAny = true;
    state.enter("gate");
    await admit(g.value.model, g.value.ideas);
  }

  const candidateCount = () => pool.filter((p) => p.reject === null).length;
  for (let round = 0; generatedAny && round < h.critic_rounds && candidateCount() < h.min_candidates; round++) {
    state.enter("critic", `only ${candidateCount()} candidates (< ${h.min_candidates}), round ${round + 1}`);
    try {
      const existing = pool.filter((p) => p.reject === null).map((p) => p.idea);
      const t = tracked(h.critic_model);
      const { ideas } = await retry(() => criticDiverge(llm, h.critic_model, ctx, existing, t.opts));
      await admit(t.served.model, ideas);
    } catch (e) {
      state.recordError(e, h.critic_model);
    }
  }

  // 4. 評価・記録層
  const ids = pool.map((_, n) => `${runId}:${n}`);
  const candidates: Candidate[] = pool.flatMap((p, n) =>
    p.reject === null ? [{ id: ids[n]!, idea: p.idea, vector: p.vector, maxSimilarity: p.maxSimilarity }] : [],
  );
  state.enter("evaluate", `${candidates.length} candidates`);
  let raw = new Map<string, { novelty: number; feasibility: number; impact: number }>();
  if (candidates.length > 0) {
    try {
      raw = await retry(() => scoreIdeas(llm, h.scorer_model, candidates, facets.constraint, tracked(h.scorer_model).opts));
    } catch (e) {
      state.recordError(e, h.scorer_model);
    }
  }
  const scored: Scored[] = candidates.map((c) => ({ ...c, scores: combineScores(raw.get(c.id), c.maxSimilarity, h.selection.weights) }));
  const selection = rankWithWildcard(scored, h.selection.top_k, h.selection.wildcards);
  const scoreOf = new Map(scored.map((s) => [s.id, s.scores]));
  const topIds = new Set(selection.top.map((s) => s.id));
  const wildIds = new Set(selection.wildcards.map((s) => s.id));

  const ideas: IdeaRecord[] = pool.map((p, n) => {
    const id = ids[n]!;
    const selected = topIds.has(id) || wildIds.has(id);
    return {
      idea_id: id,
      model: p.model,
      idea: p.idea,
      max_similarity: Math.round(p.maxSimilarity * 1e4) / 1e4,
      scores: scoreOf.get(id) ?? null,
      is_wildcard: wildIds.has(id),
      status: selected ? "pending" : "rejected",
      reject_reason: selected ? null : (p.reject ?? "not_selected"),
    };
  });

  const record: RunRecord = {
    type: "run",
    run_id: runId,
    ts: now().toISOString(),
    theme: opts.theme ?? null,
    constraints,
    audience,
    seeds,
    facets,
    config_digest: configDigest(config),
    ideas,
    errors: state.errors,
    ...(opts.actor ? { actor: opts.actor } : {}),
  };

  state.enter("store");
  store.appendEvent(record);
  store.appendVectors(pool.map((p, n) => ({ idea_id: ids[n]!, embedder: embedder.id, vector: p.vector })));
  if (!generatedAny) throw new RunFailedError(`all generator models failed (run ${runId})`, record);

  // 当たりやすい軸の重み付け: 選出 top_k の平均スコアを報酬にする（人手の accept で +1 が加わる）。
  const reward = selection.top.length > 0 ? selection.top.reduce((s, x) => s + x.scores.total, 0) / selection.top.length : 0;
  store.updateStats((stats) => applyReward(stats, facets, reward, 1));
  refreshClusters(store, embedder, config, now());

  return { record, selected: [...selection.top, ...selection.wildcards].map((s) => ideas[ids.indexOf(s.id)]!) };
}
