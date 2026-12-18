import { randomUUID } from "node:crypto";
import { applyReward, sampleFacets } from "../layers/facet_sampler.ts";
import { criticDiverge, type DivergeContext, generateIdeas } from "../layers/generator.ts";
import { type Candidate, checkConstraint, checkViability, combineScores, rankWithWildcard, type Scored, scoreIdeas } from "../layers/evaluator.ts";
import { type ClusterInput, embeddingText, gate, type InFlightIndex, LeaderClusters } from "../layers/repulsion.ts";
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
  sharedIndex?: InFlightIndex;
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
  /** 履歴（過去の run と並行中の run）との最大類似度。同じ run の先の案は含めない。 */
  historySimilarity: number;
  reject: RejectReason | null;
  constraintViolation?: string;
};

/**
 * 同じ履歴に対するクラスタリングの途中結果。リーダー法は点を足していけるので、2 回目以降は新しい案だけを足す。
 * キーは埋め込み器と閾値（設定が変われば作り直す）。
 */
const clusterStates = new WeakMap<HistoryStore, Map<string, LeaderClusters>>();

/** 履歴全体から飽和クラスタを求めてキャッシュする（このプロセスで 2 回目以降は差分だけを計算する）。 */
export function refreshClusters(store: HistoryStore, embedder: Embedder, config: Config, now = new Date()): ClusterCache {
  const { threshold, min_size } = config.harness.clusters;
  let byKey = clusterStates.get(store);
  if (!byKey) clusterStates.set(store, (byKey = new Map()));
  const key = `${embedder.id}|${threshold}`;
  let state = byKey.get(key);
  if (!state) byKey.set(key, (state = new LeaderClusters(threshold)));

  const vectors = new Map(store.loadVectors(embedder.id).map((v) => [v.idea_id, v.vector]));
  const fresh = function* (): Generator<ClusterInput> {
    for (const r of store.loadRuns()) {
      for (const i of r.ideas) {
        if (state.has(i.idea_id)) continue;
        const vector = vectors.get(i.idea_id);
        if (vector) yield { idea_id: i.idea_id, vector, title: i.idea.title, tags: i.idea.tags };
      }
    }
  };
  state.add(fresh());
  const cache = { embedder: embedder.id, built_at: now.toISOString(), clusters: state.saturated(min_size) };
  store.saveClusters(cache);
  return cache;
}

export async function runBrainstorm(opts: RunOptions, deps: RunDeps): Promise<RunResult> {
  const runId = opts.runId ?? randomUUID();
  try {
    return await runPipeline(runId, opts, deps);
  } finally {
    // 保存し終えた（または失敗した）run の案は、共有索引から外す。保存済みなら履歴ファイルから読まれる。
    deps.sharedIndex?.release(runId);
  }
}

async function runPipeline(runId: string, opts: RunOptions, deps: RunDeps): Promise<RunResult> {
  const { config, llm, embedder, store } = deps;
  const h = config.harness;
  const now = deps.now ?? (() => new Date());
  const rng = new Rng(runId);
  const state = new RunState(runId, deps.onProgress);
  const llmOpts: LlmOptions = { temperature: h.temperature, maxTokens: h.max_tokens, ...(deps.signal ? { signal: deps.signal } : {}) };
  /** 呼び直すたびに理由を進捗に出す。黙って待つと止まったように見える。 */
  const retry = <T>(model: string, fn: () => Promise<T>) =>
    withRetry(fn, {
      retries: h.llm_retries,
      ...(deps.retryDelayMs !== undefined ? { baseDelayMs: deps.retryDelayMs, maxRetryAfterMs: deps.retryDelayMs } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      onRetry: (e, attempt, delayMs) =>
        state.log(`retry ${attempt}/${h.llm_retries} [${model}] in ${Math.round(delayMs / 1000)}s: ${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`),
    });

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

  /**
   * 発散軸の制約を破る案を落とす（`selection.check_constraint`）。通った案を増やす critic が、落とした後の数を見られるよう、案を足すたびに確かめる。
   * 確かめられなかったときは記録して落とさずに進める（採点も制約の下での実現性を見る）。
   */
  const rejectConstraintBreakers = async (entries: PoolEntry[]) => {
    const open = entries.flatMap((p, n) => (p.reject === null ? [{ id: String(n), idea: p.idea, vector: p.vector, historySimilarity: p.historySimilarity }] : []));
    if (!h.selection.check_constraint || open.length === 0) return;
    try {
      const violations = await retry(h.scorer_model, () => checkConstraint(llm, h.scorer_model, open, facets.constraint, tracked(h.scorer_model).opts));
      for (const [id, violation] of violations) Object.assign(entries[Number(id)]!, { reject: "constraint", constraintViolation: violation });
      state.log(`constraint check: ${violations.size} of ${open.length} ideas break "${facets.constraint}"`);
    } catch (e) {
      state.recordError(e, h.scorer_model);
    }
  };

  // 3. 生成・反発層
  /** 複数モデルの案をまとめて 1 回で埋め込み（API の埋め込みなら呼び出し 1 回）、設定の順にゲートへ通す。 */
  const admit = async (batches: readonly { model: string; ideas: Idea[] }[]) => {
    const items = batches.flatMap((b) => b.ideas.map((idea) => ({ model: b.model, idea })));
    if (items.length === 0) return;
    const vectors = await embedder.embed(items.map((x) => embeddingText(x.idea)));
    // embed の後は同期的に読んで比べて足すので、並行 run が間に割り込まない。
    // 履歴はここで読み直す（追記分だけを解析する）。実行中に保存を終えた他 run の案も比べられる。
    const history = store.loadVectors(embedder.id, h.history_window).map((v) => v.vector);
    const index = shared ? [...history, ...shared.vectors()] : history;
    // 1 回の gate に順に通すと、先のモデルで通った案が後のモデルの案を反発する（モデルごとに通すのと同じ結果）。
    const gated = gate(items.map((x, i) => ({ item: x, vector: vectors[i]! })), index, h.similarity_threshold, passedVectors());
    const added: PoolEntry[] = [];
    for (const g of gated) {
      const reject: RejectReason | null = !g.passed ? "similarity" : checkViability(g.item.idea).ok ? null : "viability";
      added.push({ model: g.item.model, idea: g.item.idea, vector: g.vector, historySimilarity: g.historySimilarity, reject });
      if (g.passed) shared?.add(runId, g.vector);
    }
    await rejectConstraintBreakers(added);
    pool.push(...added);
    for (const b of batches) {
      const passed = gated.filter((g) => g.passed && g.item.model === b.model).length;
      state.log(`[${b.model}] ${b.ideas.length} ideas, ${passed} passed similarity gate`);
    }
  };

  // 生成モデルは並列に呼び、類似度ゲートは設定の順に通す（結果が完了順に依存しない）。
  state.enter("generate", `waiting for ${h.generator_models.length} models: ${h.generator_models.join(", ")}`);
  const generated = await Promise.allSettled(
    h.generator_models.map(async (model) => {
      const t = tracked(model);
      const { ideas } = await retry(model, () => generateIdeas(llm, model, ctx, t.opts));
      return { model: t.served.model, ideas };
    }),
  );
  const batches: { model: string; ideas: Idea[] }[] = [];
  for (const [i, g] of generated.entries()) {
    if (g.status === "fulfilled") batches.push(g.value);
    else state.recordError(g.reason, h.generator_models[i]);
  }
  const generatedAny = batches.length > 0;
  state.enter("gate");
  await admit(batches);

  const candidateCount = () => pool.filter((p) => p.reject === null).length;
  for (let round = 0; generatedAny && round < h.critic_rounds && candidateCount() < h.min_candidates; round++) {
    state.enter("critic", `only ${candidateCount()} candidates (< ${h.min_candidates}), round ${round + 1}`);
    try {
      const existing = pool.filter((p) => p.reject === null).map((p) => p.idea);
      const t = tracked(h.critic_model);
      const { ideas } = await retry(h.critic_model, () => criticDiverge(llm, h.critic_model, ctx, existing, t.opts));
      await admit([{ model: t.served.model, ideas }]);
    } catch (e) {
      state.recordError(e, h.critic_model);
    }
  }

  // 4. 評価・記録層
  const ids = pool.map((_, n) => `${runId}:${n}`);
  const candidates: Candidate[] = pool.flatMap((p, n) =>
    p.reject === null ? [{ id: ids[n]!, idea: p.idea, vector: p.vector, historySimilarity: p.historySimilarity }] : [],
  );
  state.enter("evaluate", `${candidates.length} candidates`);
  let raw = new Map<string, { novelty: number; feasibility: number; impact: number }>();
  // 候補が top_k 以下なら採点しても選出は変わらない（全件が選ばれ、ワイルドカードの残りも無い）。採点の呼び出しを省く。
  const scoringPointless = h.selection.skip_scoring_when_all_selected && candidates.length <= h.selection.top_k;
  if (scoringPointless && candidates.length > 0) state.log(`scoring skipped: all ${candidates.length} candidates are selected anyway`);
  if (candidates.length > 0 && !scoringPointless) {
    try {
      raw = await retry(h.scorer_model, () => scoreIdeas(llm, h.scorer_model, candidates, facets.constraint, tracked(h.scorer_model).opts));
    } catch (e) {
      state.recordError(e, h.scorer_model);
    }
  }
  const scored: Scored[] = candidates.map((c) => ({ ...c, scores: combineScores(raw.get(c.id), c.historySimilarity, h.selection.weights) }));
  const selection = rankWithWildcard(scored, h.selection.top_k, h.selection.wildcards);
  // 採点を省いた run は推定スコアを持たない（null）。順位付けは履歴からの距離だけで行う。
  const scoreOf = new Map(scoringPointless ? [] : scored.map((s) => [s.id, s.scores]));
  const topIds = new Set(selection.top.map((s) => s.id));
  const wildIds = new Set(selection.wildcards.map((s) => s.id));

  const ideas: IdeaRecord[] = pool.map((p, n) => {
    const id = ids[n]!;
    const selected = topIds.has(id) || wildIds.has(id);
    return {
      idea_id: id,
      model: p.model,
      idea: p.idea,
      max_similarity: Math.round(p.historySimilarity * 1e4) / 1e4,
      ...(p.constraintViolation !== undefined ? { constraint_violation: p.constraintViolation } : {}),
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
  // 採点を省いた run（候補が top_k 以下 = 飽和した軸の組み合わせ）の報酬は 0 にする。
  const reward = !scoringPointless && selection.top.length > 0 ? selection.top.reduce((s, x) => s + x.scores.total, 0) / selection.top.length : 0;
  store.updateStats((stats) => applyReward(stats, facets, reward, 1));
  refreshClusters(store, embedder, config, now());

  return { record, selected: [...selection.top, ...selection.wildcards].map((s) => ideas[ids.indexOf(s.id)]!) };
}
