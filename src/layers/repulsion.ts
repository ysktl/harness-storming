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

export function maxSimilarity(vec: readonly number[], index: readonly (readonly number[])[]): number {
  let best = 0;
  for (const v of index) best = Math.max(best, cosine(vec, v));
  return best;
}

export type GateResult<T> = { item: T; vector: number[]; maxSimilarity: number; passed: boolean };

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
    const sim = Math.max(maxSimilarity(vector, historyIndex), maxSimilarity(vector, accepted));
    const passed = sim < threshold;
    if (passed) accepted.push(vector);
    return { item, vector, maxSimilarity: sim, passed };
  });
}

export type ClusterInput = { idea_id: string; vector: number[]; title: string; tags: string[] };

/**
 * 貪欲リーダー法クラスタリング。各点を最も近いリーダーに入れ、threshold 未満なら新リーダーにする。
 * min_size 以上のクラスタをサイズ降順で返す（飽和クラスタ = ネガティブ・リスト）。
 */
export function saturatedClusters(points: readonly ClusterInput[], threshold: number, minSize: number): Cluster[] {
  const groups: { leader: ClusterInput; members: ClusterInput[] }[] = [];
  for (const p of points) {
    let best: (typeof groups)[number] | undefined;
    let bestSim = -1;
    for (const g of groups) {
      const s = cosine(p.vector, g.leader.vector);
      if (s > bestSim) {
        bestSim = s;
        best = g;
      }
    }
    if (best && bestSim >= threshold) best.members.push(p);
    else groups.push({ leader: p, members: [p] });
  }
  return groups
    .filter((g) => g.members.length >= minSize)
    .sort((a, b) => b.members.length - a.members.length || a.leader.idea_id.localeCompare(b.leader.idea_id))
    .map((g) => ({ label: clusterLabel(g.leader, g.members), size: g.members.length, idea_ids: g.members.map((m) => m.idea_id) }));
}

function clusterLabel(leader: ClusterInput, members: readonly ClusterInput[]): string {
  const counts = new Map<string, number>();
  for (const m of members) for (const t of new Set(m.tags)) counts.set(t, (counts.get(t) ?? 0) + 1);
  const topTags = [...counts.entries()]
    .filter(([, c]) => c >= 2)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([t]) => t);
  return topTags.length > 0 ? `${leader.title}（${topTags.join("・")}）` : leader.title;
}
