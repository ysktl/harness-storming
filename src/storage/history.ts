import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyReward } from "../layers/facet_sampler.ts";
import type { ClusterCache, FacetStats, HistoryEvent, ReviewRecord, RunRecord, VectorEntry } from "../harness/types.ts";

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

  /** review を反映した run 一覧（古い順）。 */
  loadRuns(): RunRecord[] {
    const events = readJsonl<HistoryEvent>(this.path("history.jsonl"));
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

  /**
   * 人手の採否を記録する。accepted へ初めて変わったときだけ、その実行の軸に報酬 +1。
   * 同じ review を繰り返しても報酬は二重加算されない。
   */
  review(ideaId: string, status: ReviewRecord["status"], now = new Date()): RunRecord["ideas"][number] {
    const found = this.findIdea(ideaId);
    if (!found) throw new Error(`unknown idea_id: ${ideaId}`);
    const wasAccepted = found.idea.status === "accepted";
    this.appendEvent({ type: "review", idea_id: ideaId, status, ts: now.toISOString() });
    if (status === "accepted" && !wasAccepted) {
      this.saveStats(applyReward(this.loadStats(), found.run.facets, 1, 0));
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
