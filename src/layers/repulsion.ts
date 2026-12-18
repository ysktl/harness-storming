import type { Cluster, Idea } from "../harness/types.ts";

/** 埋め込み対象の文字列。タイトルと要約とメカニズムで「何をする案か」を表す。 */
export function embeddingText(idea: Idea): string {
  return `${idea.title}\n${idea.summary}\n${idea.mechanism}`;
}

export function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * 単位ベクトル同士のコサイン類似度（= 内積）。埋め込み器は L2 正規化したベクトルを返す約束なので、
 * 履歴全体との比較ではノルムの計算を省く。零ベクトルは 0 になり cosine と同じ。
 */
export function unitSimilarity(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i]! * b[i]!;
  return dot;
}

export function maxSimilarity(vec: readonly number[], index: readonly (readonly number[])[]): number {
  let best = 0;
  for (const v of index) {
    const s = unitSimilarity(vec, v);
    if (s > best) best = s;
  }
  return best;
}

/**
 * 並行して走る run が類似度ゲートを通した案のうち、まだ履歴ファイルに書かれていないもの。
 * run は保存し終えたら release する（以後は履歴ファイルから読まれるので、二重に比べない）。
 */
export class InFlightIndex {
  private readonly byRun = new Map<string, number[][]>();

  add(runId: string, vector: number[]): void {
    let list = this.byRun.get(runId);
    if (!list) this.byRun.set(runId, (list = []));
    list.push(vector);
  }

  release(runId: string): void {
    this.byRun.delete(runId);
  }

  vectors(): number[][] {
    return [...this.byRun.values()].flat();
  }
}

/**
 * maxSimilarity はゲートの判定に使った値（履歴と、同じバッチで先に通った候補の最大）。
 * historySimilarity は履歴だけとの最大。同じ run の中の順番に左右されないので、新規性の計算にはこちらを使う。
 */
export type GateResult<T> = { item: T; vector: number[]; maxSimilarity: number; historySimilarity: number; passed: boolean };

/**
 * 類似度ゲート。履歴索引と、このバッチで既に通過した候補の両方に対して比較し、
 * 閾値以上なら棄却する。入力順に処理するので結果は決定論的。
 */
export function gate<T>(
  items: readonly { item: T; vector: number[] }[],
  historyIndex: readonly (readonly number[])[],
  threshold: number,
  alreadyAccepted: readonly (readonly number[])[] = [],
): GateResult<T>[] {
  const accepted: (readonly number[])[] = [...alreadyAccepted];
  return items.map(({ item, vector }) => {
    const historySimilarity = maxSimilarity(vector, historyIndex);
    const sim = Math.max(historySimilarity, maxSimilarity(vector, accepted));
    const passed = sim < threshold;
    if (passed) accepted.push(vector);
    return { item, vector, maxSimilarity: sim, historySimilarity, passed };
  });
}

export type ClusterInput = { idea_id: string; vector: number[]; title: string; tags: string[] };

/**
 * 貪欲リーダー法クラスタリング。各点を最も近いリーダーに入れ、threshold 未満なら新リーダーにする。
 * リーダーは一度決まると動かないので、点を後から足しても、最初から全点を入れたときと同じ結果になる。
 * loop では run のたびに新しい案だけを足す（履歴全体の再計算をしない）。
 */
export class LeaderClusters {
  private readonly threshold: number;
  private readonly groups: { leader: ClusterInput; members: ClusterInput[] }[] = [];
  private readonly seen = new Set<string>();

  constructor(threshold: number) {
    this.threshold = threshold;
  }

  /** まだ入れていない点だけを順に入れる。 */
  add(points: Iterable<ClusterInput>): this {
    for (const p of points) {
      if (this.seen.has(p.idea_id)) continue;
      this.seen.add(p.idea_id);
      let best: (typeof this.groups)[number] | undefined;
      let bestSim = -1;
      for (const g of this.groups) {
        const s = unitSimilarity(p.vector, g.leader.vector);
        if (s > bestSim) {
          bestSim = s;
          best = g;
        }
      }
      if (best && bestSim >= this.threshold) best.members.push(p);
      else this.groups.push({ leader: p, members: [p] });
    }
    return this;
  }

  has(ideaId: string): boolean {
    return this.seen.has(ideaId);
  }

  /** min_size 以上のクラスタをサイズ降順で返す（飽和クラスタ = ネガティブ・リスト）。 */
  saturated(minSize: number): Cluster[] {
    return this.groups
      .filter((g) => g.members.length >= minSize)
      .sort((a, b) => b.members.length - a.members.length || a.leader.idea_id.localeCompare(b.leader.idea_id))
      .map((g) => ({ label: clusterLabel(g.leader, g.members), size: g.members.length, idea_ids: g.members.map((m) => m.idea_id) }));
  }
}

export function saturatedClusters(points: readonly ClusterInput[], threshold: number, minSize: number): Cluster[] {
  return new LeaderClusters(threshold).add(points).saturated(minSize);
}

function clusterLabel(leader: ClusterInput, members: readonly ClusterInput[]): string {
  const counts = new Map<string, number>();
  for (const m of members) for (const t of new Set(m.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
  const topTags = [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([t]) => t);
  return topTags.length > 0 ? `${leader.title} (${topTags.join(", ")})` : leader.title;
}
