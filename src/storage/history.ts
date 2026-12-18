import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyReward } from "../layers/facet_sampler.ts";
import type { ClusterCache, FacetStats, HistoryEvent, ReviewRecord, RunRecord, VectorEntry } from "../harness/types.ts";
import { withFileLock } from "./lock.ts";

/** モデル ID → 冷却が明ける時刻（epoch ms）。 */
export type ModelHealth = Record<string, number>;

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as T);
}

function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

/** data/ 配下の JSONL / JSON 永続化。history.jsonl は追記専用で、review は読み込み時に畳み込む。 */
export class HistoryStore {
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  appendEvent(event: HistoryEvent): void {
    appendFileSync(this.path("history.jsonl"), `${JSON.stringify(event)}\n`);
  }

  private loadEvents(): HistoryEvent[] {
    return readJsonl<HistoryEvent>(this.path("history.jsonl"));
  }

  /** review を反映した run 一覧（古い順）。 */
  loadRuns(): RunRecord[] {
    const events = this.loadEvents();
    const runs = events.filter((e): e is RunRecord => e.type === "run");
    const byIdea = new Map<string, RunRecord["ideas"][number]>();
    for (const r of runs) for (const i of r.ideas) byIdea.set(i.idea_id, i);
    for (const e of events) {
      if (e.type !== "review") continue;
      const idea = byIdea.get(e.idea_id);
      if (idea) idea.status = e.status;
    }
    return runs;
  }

  findIdea(ideaId: string): { run: RunRecord; idea: RunRecord["ideas"][number] } | null {
    for (const run of this.loadRuns()) {
      const idea = run.ideas.find((i) => i.idea_id === ideaId);
      if (idea) return { run, idea };
    }
    return null;
  }

  /** ある案への review イベント（古い順）。 */
  loadReviews(ideaId: string): ReviewRecord[] {
    return this.loadEvents().filter((e): e is ReviewRecord => e.type === "review" && e.idea_id === ideaId);
  }

  /**
   * 人手の採否を記録する。accepted へ初めて変わったときだけ、その実行の軸に報酬 +1。
   * 同じ review を繰り返しても報酬は二重加算されない。
   */
  review(
    ideaId: string,
    status: ReviewRecord["status"],
    opts: { reason?: string; now?: Date; actor?: string } = {},
  ): RunRecord["ideas"][number] {
    const found = this.findIdea(ideaId);
    if (!found) throw new Error(`unknown idea_id: ${ideaId}`);
    const wasAccepted = found.idea.status === "accepted";
    const reason = opts.reason?.trim();
    this.appendEvent({
      type: "review",
      idea_id: ideaId,
      status,
      ...(reason ? { reason } : {}),
      ts: (opts.now ?? new Date()).toISOString(),
      ...(opts.actor ? { actor: opts.actor } : {}),
    });
    if (status === "accepted" && !wasAccepted) {
      this.updateStats((stats) => applyReward(stats, found.run.facets, 1, 0));
    }
    return { ...found.idea, status };
  }

  loadVectors(embedderId: string, window = 0): VectorEntry[] {
    const all = readJsonl<VectorEntry>(this.path("vectors.jsonl")).filter((v) => v.embedder === embedderId);
    return window > 0 ? all.slice(-window) : all;
  }

  appendVectors(entries: readonly VectorEntry[]): void {
    if (entries.length === 0) return;
    appendFileSync(this.path("vectors.jsonl"), entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  }

  loadStats(): FacetStats {
    const p = this.path("facet_stats.json");
    return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as FacetStats) : {};
  }

  saveStats(stats: FacetStats): void {
    writeJsonAtomic(this.path("facet_stats.json"), stats);
  }

  /** 読んで更新して書くまでをロックの中で行う。複数プロセスの loop が同時に報酬を足しても失われない。 */
  updateStats(update: (stats: FacetStats) => FacetStats): FacetStats {
    return withFileLock(this.path("facet_stats.json"), () => {
      const next = update(this.loadStats());
      this.saveStats(next);
      return next;
    });
  }

  /** RoutedLlm に渡す保存先（model_health.json）。 */
  healthPersistence(): { load(now: number): ModelHealth; save(update: ModelHealth, now: number): void } {
    return { load: (now) => this.loadModelHealth(now), save: (update, now) => void this.mergeModelHealth(update, now) };
  }

  /** 冷却中のモデル（明けたものは除く）。 */
  loadModelHealth(now = Date.now()): ModelHealth {
    const p = this.path("model_health.json");
    if (!existsSync(p)) return {};
    try {
      const raw = JSON.parse(readFileSync(p, "utf8")) as ModelHealth;
      return Object.fromEntries(Object.entries(raw).filter(([, t]) => typeof t === "number" && t > now));
    } catch {
      return {}; // 壊れていたら冷却なしとして扱う（次の書き込みで直る）
    }
  }

  /** 冷却を足す。他プロセスの記録と合わせ、遅い方の時刻を残す。 */
  mergeModelHealth(update: ModelHealth, now = Date.now()): ModelHealth {
    return withFileLock(this.path("model_health.json"), () => {
      const merged = this.loadModelHealth(now);
      for (const [m, t] of Object.entries(update)) if (t > (merged[m] ?? 0)) merged[m] = t;
      writeJsonAtomic(this.path("model_health.json"), merged);
      return merged;
    });
  }

  loadClusters(embedderId: string): ClusterCache | null {
    const p = this.path("clusters.json");
    if (!existsSync(p)) return null;
    const cache = JSON.parse(readFileSync(p, "utf8")) as ClusterCache;
    return cache.embedder === embedderId ? cache : null;
  }

  saveClusters(cache: ClusterCache): void {
    writeJsonAtomic(this.path("clusters.json"), cache);
  }
}
