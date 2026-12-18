import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
  type Config,
  FACET_AXES,
  type FacetsConfig,
  type HarnessConfig,
  type SeedSource,
  type SeedsConfig,
  type WeightedValue,
} from "./types.ts";

export const TEMPERATURE_CEILING = 1.2;

class ConfigError extends Error {}

function fail(file: string, path: string, msg: string): never {
  throw new ConfigError(`${file}: ${path}: ${msg}`);
}

type Obj = Record<string, unknown>;

function obj(file: string, path: string, v: unknown): Obj {
  if (typeof v !== "object" || v === null || Array.isArray(v)) fail(file, path, "expected a mapping");
  return v as Obj;
}
function str(file: string, path: string, v: unknown): string {
  if (typeof v !== "string" || v.trim() === "") fail(file, path, "expected a non-empty string");
  return v;
}
function num(file: string, path: string, v: unknown, min = -Infinity, max = Infinity): number {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
    fail(file, path, `expected a number in [${min}, ${max}]`);
  }
  return v;
}
function strList(file: string, path: string, v: unknown): string[] {
  if (!Array.isArray(v) || v.length === 0) fail(file, path, "expected a non-empty list");
  return v.map((x, i) => str(file, `${path}[${i}]`, x));
}

function parseWeighted(file: string, path: string, v: unknown): WeightedValue[] {
  if (!Array.isArray(v) || v.length === 0) fail(file, path, "expected a non-empty list");
  return v.map((item, i) => {
    const o = obj(file, `${path}[${i}]`, item);
    return { value: str(file, `${path}[${i}].value`, o.value), weight: num(file, `${path}[${i}].weight`, o.weight ?? 1, 0) };
  });
}

export function parseFacets(raw: unknown, file = "facets.yaml"): FacetsConfig {
  const o = obj(file, "$", raw);
  const out = {} as FacetsConfig;
  for (const axis of FACET_AXES) out[axis] = parseWeighted(file, axis, o[axis]);
  return out;
}

export function parseSeeds(raw: unknown, file = "seeds.yaml"): SeedsConfig {
  const o = obj(file, "$", raw);
  if (!Array.isArray(o.sources) || o.sources.length === 0) fail(file, "sources", "expected a non-empty list");
  const sources = o.sources.map((s, i): SeedSource => {
    const p = `sources[${i}]`;
    const so = obj(file, p, s);
    const id = str(file, `${p}.id`, so.id);
    const weight = num(file, `${p}.weight`, so.weight ?? 1, 0);
    switch (so.kind) {
      case "list":
        return { id, kind: "list", weight, items: strList(file, `${p}.items`, so.items) };
      case "rss":
        return { id, kind: "rss", weight, url: str(file, `${p}.url`, so.url) };
      case "tuple": {
        const dims = obj(file, `${p}.dimensions`, so.dimensions);
        const dimensions: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(dims)) dimensions[k] = strList(file, `${p}.dimensions.${k}`, v);
        if (Object.keys(dimensions).length === 0) fail(file, `${p}.dimensions`, "expected at least one dimension");
        return { id, kind: "tuple", weight, dimensions };
      }
      default:
        fail(file, `${p}.kind`, "expected list | tuple | rss");
    }
  });
  return {
    sample_k: num(file, "sample_k", o.sample_k ?? 2, 1),
    min_live_seeds: num(file, "min_live_seeds", o.min_live_seeds ?? 0, 0),
    fetch_timeout_ms: num(file, "fetch_timeout_ms", o.fetch_timeout_ms ?? 8000, 100),
    sources,
  };
}

export function parseHarness(raw: unknown, file = "harness.yaml"): HarnessConfig {
  const o = obj(file, "$", raw);
  const clusters = obj(file, "clusters", o.clusters);
  const selection = obj(file, "selection", o.selection);
  const weights = obj(file, "selection.weights", selection.weights);
  const embedding = obj(file, "embedding", o.embedding);
  const provider = embedding.provider;
  if (provider !== "hash" && provider !== "openrouter") fail(file, "embedding.provider", "expected hash | openrouter");
  return {
    generator_models: strList(file, "generator_models", o.generator_models),
    critic_model: str(file, "critic_model", o.critic_model),
    scorer_model: str(file, "scorer_model", o.scorer_model),
    temperature: num(file, "temperature", o.temperature, 0, TEMPERATURE_CEILING),
    max_tokens: num(file, "max_tokens", o.max_tokens, 256),
    ideas_per_model: num(file, "ideas_per_model", o.ideas_per_model, 1, 50),
    llm_retries: num(file, "llm_retries", o.llm_retries ?? 2, 0, 10),
    llm_timeout_ms: num(file, "llm_timeout_ms", o.llm_timeout_ms ?? 180000, 1000),
    similarity_threshold: num(file, "similarity_threshold", o.similarity_threshold, 0, 1),
    history_window: num(file, "history_window", o.history_window ?? 0, 0),
    min_candidates: num(file, "min_candidates", o.min_candidates, 0),
    critic_rounds: num(file, "critic_rounds", o.critic_rounds ?? 1, 0, 5),
    clusters: {
      threshold: num(file, "clusters.threshold", clusters.threshold, 0, 1),
      min_size: num(file, "clusters.min_size", clusters.min_size, 2),
      top_m: num(file, "clusters.top_m", clusters.top_m, 0),
    },
    static_anti_patterns: Array.isArray(o.static_anti_patterns)
      ? o.static_anti_patterns.map((x, i) => str(file, `static_anti_patterns[${i}]`, x))
      : [],
    selection: {
      top_k: num(file, "selection.top_k", selection.top_k, 1),
      wildcards: num(file, "selection.wildcards", selection.wildcards, 0),
      weights: {
        novelty: num(file, "selection.weights.novelty", weights.novelty, 0),
        feasibility: num(file, "selection.weights.feasibility", weights.feasibility, 0),
        impact: num(file, "selection.weights.impact", weights.impact, 0),
      },
    },
    embedding: {
      provider,
      model: str(file, "embedding.model", embedding.model),
      dims: num(file, "embedding.dims", embedding.dims ?? 512, 16, 8192),
    },
    data_dir: str(file, "data_dir", o.data_dir ?? "data"),
  };
}

function readYaml(path: string): unknown {
  return parse(readFileSync(path, "utf8"));
}

/** config/ 配下の 3 ファイルを読み込み検証する。data_dir は rootDir 基準に解決する。 */
export function loadConfig(rootDir: string): Config {
  const dir = join(rootDir, "config");
  const harness = parseHarness(readYaml(join(dir, "harness.yaml")));
  return {
    harness: { ...harness, data_dir: join(rootDir, harness.data_dir) },
    facets: parseFacets(readYaml(join(dir, "facets.yaml"))),
    seeds: parseSeeds(readYaml(join(dir, "seeds.yaml"))),
  };
}

/** ログに残す設定スナップショットの短いダイジェスト。 */
export function configDigest(config: Config): string {
  const { data_dir: _ignored, ...rest } = config.harness;
  return createHash("sha256")
    .update(JSON.stringify({ harness: rest, facets: config.facets, seeds: config.seeds }))
    .digest("hex")
    .slice(0, 12);
}
