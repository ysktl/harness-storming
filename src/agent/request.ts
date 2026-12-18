/**
 * ユースケースの入力検証（境界）。エージェント・CLI・pi のどこから来た入力も、ここを通してから処理する。
 */
import type { RunDeps } from "../harness/runner.ts";
import { AgentError } from "./contract.ts";

export type Params = Record<string, unknown>;

/** 名前は知っているが、この版では扱えない条件。黙って無視せずエラーにする。 */
const UNSUPPORTED: Record<string, string> = {
  goals: "goals is not supported yet; express the goal in theme",
  idea_count: "idea_count is not supported; the number of ideas per model is fixed by config/harness.yaml",
  avoid: "avoid is not supported yet; the harness already repels ideas similar to past ones",
  prefer: "prefer is not supported yet; put soft preferences in theme",
  temperature: "temperature is fixed by config/harness.yaml (diversity comes from seeds and facets)",
  model: "models are fixed by config/harness.yaml",
};

export function asParams(raw: unknown, allowed: readonly string[]): Params {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new AgentError("invalid_input", "parameters must be an object");
  const p = raw as Params;
  for (const key of Object.keys(p)) {
    if (allowed.includes(key)) continue;
    if (key in UNSUPPORTED) throw new AgentError("unsupported_option", UNSUPPORTED[key]!, { field: key });
    throw new AgentError("invalid_input", `unknown parameter: ${key} (allowed: ${allowed.join(", ")})`, { field: key });
  }
  return p;
}

export function optString(p: Params, key: string, max: number): string | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.trim() === "") throw new AgentError("invalid_input", `${key} must be a non-empty string (omit it instead)`, { field: key });
  if (v.length > max) throw new AgentError("invalid_input", `${key} must be at most ${max} characters`, { field: key });
  return v.trim();
}

export function reqString(p: Params, key: string, max: number): string {
  const v = optString(p, key, max);
  if (v === undefined) throw new AgentError("invalid_input", `${key} is required`, { field: key });
  return v;
}

export function optStringList(p: Params, key: string, maxItems: number, maxLen: number): string[] | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw new AgentError("invalid_input", `${key} must be an array of strings`, { field: key });
  if (v.length > maxItems) throw new AgentError("invalid_input", `${key} accepts at most ${maxItems} items`, { field: key });
  return v.map((x, i) => {
    if (typeof x !== "string" || x.trim() === "") throw new AgentError("invalid_input", `${key}[${i}] must be a non-empty string`, { field: key });
    if (x.length > maxLen) throw new AgentError("invalid_input", `${key}[${i}] must be at most ${maxLen} characters`, { field: key });
    return x.trim();
  });
}

export function optNumber(p: Params, key: string, min: number, max: number, integer = false): number | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
    throw new AgentError("invalid_input", `${key} must be ${integer ? "an integer" : "a number"} in [${min}, ${max}]`, { field: key });
  }
  return v;
}

export function optBoolean(p: Params, key: string): boolean | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new AgentError("invalid_input", `${key} must be a boolean`, { field: key });
  return v;
}

export const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** brainstorm と loop に共通する依頼の中身。 */
export type RequestBasics = { theme: string | null; constraints: string[]; audience: string | null; offline: boolean };

export function parseRequestBasics(p: Params): RequestBasics {
  return {
    theme: optString(p, "theme", 200) ?? null,
    constraints: optStringList(p, "constraints", 10, 200) ?? [],
    audience: optString(p, "audience", 200) ?? null,
    offline: optBoolean(p, "offline") ?? false,
  };
}

/** offline なら rss シードを取りに行かない（fetchFeed を外す）。 */
export function feedPolicy(deps: RunDeps, offline: boolean): RunDeps {
  if (!offline || !deps.fetchFeed) return deps;
  const { fetchFeed: _omit, ...rest } = deps;
  return rest;
}
