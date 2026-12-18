import type { Rng } from "../harness/rng.ts";
import type { Seed, SeedSource, SeedsConfig } from "../harness/types.ts";

/** RSS/Atom の URL から項目タイトル一覧を返す。 */
export type FeedFetcher = (url: string, timeoutMs: number) => Promise<string[]>;

export type SeedSamplerOptions = {
  /** undefined ならオフライン（rss ソースは使わない）。 */
  fetchFeed?: FeedFetcher;
  onWarning?: (message: string) => void;
};

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeXmlText(s: string): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/\s+/g, " ")
    .trim();
}

/** RSS の <item> と Atom の <entry> からタイトルを抜き出す。 */
export function parseFeedTitles(xml: string): string[] {
  const titles: string[] = [];
  for (const m of xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)) {
    const t = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(m[0]);
    const text = t ? decodeXmlText(t[1]!) : "";
    if (text) titles.push(text);
  }
  return titles;
}

export const httpFeedFetcher: FeedFetcher = async (url, timeoutMs) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { "user-agent": "pi-brainstorm-harness" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return parseFeedTitles(await res.text());
};

function drawStatic(rng: Rng, source: Exclude<SeedSource, { kind: "rss" }>): Seed {
  if (source.kind === "list") return { source: source.id, kind: "list", text: rng.pick(source.items) };
  const parts = Object.entries(source.dimensions).map(([dim, values]) => `${dim}=${rng.pick(values)}`);
  return { source: source.id, kind: "tuple", text: parts.join(" / ") };
}

async function drawLive(
  rng: Rng,
  source: Extract<SeedSource, { kind: "rss" }>,
  cfg: SeedsConfig,
  opts: SeedSamplerOptions,
): Promise<Seed | null> {
  if (!opts.fetchFeed) return null;
  try {
    const titles = await opts.fetchFeed(source.url, cfg.fetch_timeout_ms);
    if (titles.length === 0) throw new Error("feed has no items");
    return { source: `rss:${source.id}`, kind: "rss", text: rng.pick(titles) };
  } catch (e) {
    opts.onWarning?.(`seed source ${source.id} unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/**
 * 外部シードを k 件抽出する。オンライン時は先に rss から min_live_seeds 件を確保し、
 * 残りを全ソースから重み付き非復元抽出で埋める。取得に失敗したソースは飛ばす。
 */
export async function sampleSeeds(rng: Rng, cfg: SeedsConfig, opts: SeedSamplerOptions = {}): Promise<Seed[]> {
  const online = opts.fetchFeed !== undefined;
  const usable = cfg.sources.filter((s) => s.weight > 0 && (online || s.kind !== "rss"));
  const seeds: Seed[] = [];
  const used = new Set<string>();

  const take = async (pool: SeedSource[], want: number) => {
    let remaining = pool.filter((s) => !used.has(s.id));
    while (seeds.length < want && remaining.length > 0) {
      const [source] = rng.sampleWeighted(remaining, (s) => s.weight, 1);
      used.add(source!.id);
      remaining = remaining.filter((s) => s !== source);
      const seed = source!.kind === "rss" ? await drawLive(rng, source!, cfg, opts) : drawStatic(rng, source!);
      if (seed) seeds.push(seed);
    }
  };

  if (online) await take(usable.filter((s) => s.kind === "rss"), Math.min(cfg.min_live_seeds, cfg.sample_k));
  await take(usable, cfg.sample_k);
  if (seeds.length === 0) throw new Error("no seed source produced a seed");
  return seeds;
}
