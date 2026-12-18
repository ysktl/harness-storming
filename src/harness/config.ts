import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import {
  type Config,
  EMBEDDING_PROVIDERS,
  type EmbeddingProvider,
  FACET_AXES,
  FAILURE_KINDS,
  type FacetsConfig,
  type FailureKind,
  type HarnessConfig,
  type Permission,
  PERMISSIONS,
  type PrincipalPolicy,
  type RateLimitRule,
  type RbacConfig,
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
function bool(file: string, path: string, v: unknown): boolean {
  if (typeof v !== "boolean") fail(file, path, "expected true or false");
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

function parseRule(file: string, path: string, v: unknown): RateLimitRule {
  const o = obj(file, path, v);
  return { rpm: num(file, `${path}.rpm`, o.rpm, 1, 10000), concurrency: num(file, `${path}.concurrency`, o.concurrency, 1, 256) };
}

const DEFAULT_COOLDOWN_MS: Record<FailureKind, number> = { rate_limited: 60_000, exhausted: 3_600_000, unavailable: 3_600_000, transient: 15_000 };

function parseRouting(file: string, v: unknown): HarnessConfig["routing"] {
  const o = v === undefined ? {} : obj(file, "routing", v);
  const cd = o.cooldown_ms === undefined ? {} : obj(file, "routing.cooldown_ms", o.cooldown_ms);
  for (const k of Object.keys(cd)) if (!FAILURE_KINDS.includes(k as FailureKind)) fail(file, `routing.cooldown_ms.${k}`, `expected one of ${FAILURE_KINDS.join(" | ")}`);
  const cooldown_ms = { ...DEFAULT_COOLDOWN_MS };
  for (const k of FAILURE_KINDS) if (cd[k] !== undefined) cooldown_ms[k] = num(file, `routing.cooldown_ms.${k}`, cd[k], 0);
  return {
    // 空でよい（切替先なし）。ローカルの ollama だけで回す既定がこれ。
    fallback_models: o.fallback_models === undefined || (Array.isArray(o.fallback_models) && o.fallback_models.length === 0) ? [] : strList(file, "routing.fallback_models", o.fallback_models),
    cooldown_ms,
  };
}

function parseRateLimits(file: string, v: unknown): HarnessConfig["rate_limits"] {
  const o = v === undefined ? {} : obj(file, "rate_limits", v);
  const p = o.providers === undefined ? {} : obj(file, "rate_limits.providers", o.providers);
  const providers: Record<string, RateLimitRule> = {};
  for (const [k, rule] of Object.entries(p)) providers[k] = parseRule(file, `rate_limits.providers.${k}`, rule);
  return {
    max_wait_ms: num(file, "rate_limits.max_wait_ms", o.max_wait_ms ?? 20_000, 0),
    providers: { ...providers, default: providers.default ?? { rpm: 20, concurrency: 2 } },
  };
}

function parseOllama(file: string, v: unknown): HarnessConfig["ollama"] {
  const o = v === undefined ? {} : obj(file, "ollama", v);
  return {
    base_url: str(file, "ollama.base_url", o.base_url ?? "http://127.0.0.1:11434"),
    num_ctx: num(file, "ollama.num_ctx", o.num_ctx ?? 8192, 512),
    keep_alive: str(file, "ollama.keep_alive", o.keep_alive ?? "10m"),
    think: o.think === undefined || o.think === null ? null : bool(file, "ollama.think", o.think),
  };
}

function parseLoop(file: string, v: unknown): HarnessConfig["loop"] {
  const o = v === undefined ? {} : obj(file, "loop", v);
  return {
    concurrency: num(file, "loop.concurrency", o.concurrency ?? 2, 1, 32),
    max_consecutive_failures: num(file, "loop.max_consecutive_failures", o.max_consecutive_failures ?? 3, 1),
    max_calls: num(file, "loop.max_calls", o.max_calls ?? 300, 1),
  };
}

export function parseHarness(raw: unknown, file = "harness.yaml"): HarnessConfig {
  const o = obj(file, "$", raw);
  const clusters = obj(file, "clusters", o.clusters);
  const selection = obj(file, "selection", o.selection);
  const weights = obj(file, "selection.weights", selection.weights);
  const embedding = obj(file, "embedding", o.embedding);
  const provider = embedding.provider;
  if (!EMBEDDING_PROVIDERS.includes(provider as EmbeddingProvider)) fail(file, "embedding.provider", `expected ${EMBEDDING_PROVIDERS.join(" | ")}`);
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
      skip_scoring_when_all_selected: bool(file, "selection.skip_scoring_when_all_selected", selection.skip_scoring_when_all_selected ?? true),
      check_constraint: bool(file, "selection.check_constraint", selection.check_constraint ?? true),
    },
    embedding: {
      provider: provider as EmbeddingProvider,
      model: str(file, "embedding.model", embedding.model),
      dims: num(file, "embedding.dims", embedding.dims ?? 512, 16, 8192),
    },
    ollama: parseOllama(file, o.ollama),
    routing: parseRouting(file, o.routing),
    rate_limits: parseRateLimits(file, o.rate_limits),
    loop: parseLoop(file, o.loop),
    data_dir: str(file, "data_dir", o.data_dir ?? "data"),
  };
}

function parsePolicy(file: string, path: string, v: unknown, roles: Record<string, Permission[]>): PrincipalPolicy {
  const o = obj(file, path, v);
  const role = str(file, `${path}.role`, o.role);
  if (!(role in roles)) fail(file, `${path}.role`, `unknown role ${role} (defined: ${Object.keys(roles).join(", ")})`);
  return { role, max_runs_per_hour: o.max_runs_per_hour === undefined || o.max_runs_per_hour === null ? null : num(file, `${path}.max_runs_per_hour`, o.max_runs_per_hour, 0) };
}

export function parseRbac(raw: unknown, file = "rbac.yaml"): RbacConfig {
  const o = obj(file, "$", raw);
  const rolesRaw = obj(file, "roles", o.roles);
  const roles: Record<string, Permission[]> = {};
  for (const [name, perms] of Object.entries(rolesRaw)) {
    if (!Array.isArray(perms)) fail(file, `roles.${name}`, "expected a list of permissions");
    roles[name] = perms.map((p, i) => {
      if (!PERMISSIONS.includes(p as Permission)) fail(file, `roles.${name}[${i}]`, `expected one of ${PERMISSIONS.join(" | ")}`);
      return p as Permission;
    });
  }
  if (Object.keys(roles).length === 0) fail(file, "roles", "expected at least one role");
  const principalsRaw = o.principals === undefined ? {} : obj(file, "principals", o.principals);
  const principals: Record<string, PrincipalPolicy> = {};
  for (const [name, p] of Object.entries(principalsRaw)) principals[name] = parsePolicy(file, `principals.${name}`, p, roles);
  return { roles, principals, default: parsePolicy(file, "default", o.default, roles) };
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
    rbac: parseRbac(readYaml(join(dir, "rbac.yaml"))),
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
