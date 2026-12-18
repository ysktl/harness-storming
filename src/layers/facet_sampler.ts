import type { Rng } from "../harness/rng.ts";
import { FACET_AXES, type FacetAxis, type FacetDraw, type FacetsConfig, type FacetStats } from "../harness/types.ts";

const MULTIPLIER_MIN = 0.25;
const MULTIPLIER_MAX = 4;

export function statsKey(axis: FacetAxis, value: string): string {
  return `${axis}::${value}`;
}

/** 平滑化した報酬率を 1.0 中心の倍率にする。未試行は 1.0。 */
export function banditMultiplier(stat: { trials: number; reward: number } | undefined): number {
  if (!stat || stat.trials === 0) return 1;
  const m = (2 * (stat.reward + 1)) / (stat.trials + 2);
  return Math.min(MULTIPLIER_MAX, Math.max(MULTIPLIER_MIN, m));
}

/** 4 軸をそれぞれ独立に重み付き抽選する。 */
export function sampleFacets(rng: Rng, facets: FacetsConfig, stats: FacetStats, antiPatterns: string[]): FacetDraw {
  const draw = { anti_patterns: antiPatterns } as FacetDraw;
  for (const axis of FACET_AXES) {
    const axisRng = rng.fork(axis);
    draw[axis] = axisRng.weightedPick(
      facets[axis].map((v) => ({ value: v.value, weight: v.weight * banditMultiplier(stats[statsKey(axis, v.value)]) })),
    );
  }
  return draw;
}

/** 1 実行ぶんの報酬を軸統計へ加える（trials は呼び出し側の指定で加算）。 */
export function applyReward(stats: FacetStats, draw: FacetDraw, reward: number, trials: number): FacetStats {
  const next: FacetStats = { ...stats };
  for (const axis of FACET_AXES) {
    const key = statsKey(axis, draw[axis]);
    const cur = next[key] ?? { trials: 0, reward: 0 };
    next[key] = { trials: cur.trials + trials, reward: cur.reward + reward };
  }
  return next;
}
