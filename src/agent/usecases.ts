/**
 * エージェント向けユースケース。入力検証はここ（境界）でだけ行い、コアの runBrainstorm / HistoryStore を呼ぶ。
 * 読み取り系（searchIdeas / getIdea）は副作用を持たない。
 */
import { type RunDeps, RunFailedError, runBrainstorm } from "../harness/runner.ts";
import type { IdeaRecord, IdeaStatus, RunRecord, Seed } from "../harness/types.ts";
import type { HistoryStore } from "../storage/history.ts";
import {
  AgentError,
  type AgentIdeaDetail,
  type AgentReviewResult,
  type AgentRunResult,
  type AgentSearchResult,
  SCHEMAS,
  toAgentIdea,
  toAgentRunResult,
  toAgentSummary,
  toWarnings,
} from "./contract.ts";

// ---- 入力検証 --------------------------------------------------------------

type Params = Record<string, unknown>;

/** 名前は知っているが、この版では扱えない条件。黙って無視せずエラーにする。 */
const UNSUPPORTED: Record<string, string> = {
  goals: "goals is not supported yet; express the goal in theme",
  idea_count: "idea_count is not supported; the number of ideas per model is fixed by config/harness.yaml",
  avoid: "avoid is not supported yet; the harness already repels ideas similar to past ones",
  prefer: "prefer is not supported yet; put soft preferences in theme",
  temperature: "temperature is fixed by config/harness.yaml (diversity comes from seeds and facets)",
  model: "models are fixed by config/harness.yaml",
};

function asParams(raw: unknown, allowed: readonly string[]): Params {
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

function optString(p: Params, key: string, max: number): string | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || v.trim() === "") throw new AgentError("invalid_input", `${key} must be a non-empty string (omit it instead)`, { field: key });
  if (v.length > max) throw new AgentError("invalid_input", `${key} must be at most ${max} characters`, { field: key });
  return v.trim();
}

function reqString(p: Params, key: string, max: number): string {
  const v = optString(p, key, max);
  if (v === undefined) throw new AgentError("invalid_input", `${key} is required`, { field: key });
  return v;
}

function optStringList(p: Params, key: string, maxItems: number, maxLen: number): string[] | undefined {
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

function optNumber(p: Params, key: string, min: number, max: number, integer = false): number | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
    throw new AgentError("invalid_input", `${key} must be ${integer ? "an integer" : "a number"} in [${min}, ${max}]`, { field: key });
  }
  return v;
}

function optBoolean(p: Params, key: string): boolean | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new AgentError("invalid_input", `${key} must be a boolean`, { field: key });
  return v;
}

const RUN_ID = /^[A-Za-z0-9._-]{1,64}$/;

// ---- 短縮 ID ---------------------------------------------------------------

/**
 * run の参照を解決する。完全一致 → `latest`（最新の run）→ 一意な前方一致の順。
 * 見つからなければ null。前方一致が複数あれば候補付きで invalid_input。
 */
export function resolveRunRef(runs: readonly RunRecord[], ref: string, field: string): RunRecord | null {
  const exact = runs.find((r) => r.run_id === ref);
  if (exact) return exact;
  if (ref === "latest") return runs.at(-1) ?? null;
  const ids = [...new Set(runs.filter((r) => r.run_id.startsWith(ref)).map((r) => r.run_id))];
  if (ids.length > 1) throw new AgentError("invalid_input", `${field} "${ref}" matches several runs; use a longer prefix`, { field, details: { candidates: ids.slice(0, 10) } });
  return ids.length === 1 ? runs.findLast((r) => r.run_id === ids[0])! : null;
}

/** 完全な idea_id、`<run の前方一致>:<番号>`、`latest:<番号>` を完全な idea_id にする。 */
export function resolveIdeaRef(store: HistoryStore, ref: string, field = "idea_id"): string {
  if (store.findIdea(ref)) return ref;
  const colon = ref.lastIndexOf(":");
  const notFound = () => new AgentError("not_found", `unknown idea_id: ${ref} (use search_ideas to find ids)`, { field });
  if (colon <= 0) throw notFound();
  const run = resolveRunRef(store.loadRuns(), ref.slice(0, colon), field);
  const id = run ? `${run.run_id}:${ref.slice(colon + 1)}` : null;
  if (!id || !run!.ideas.some((i) => i.idea_id === id)) throw notFound();
  return id;
}

// ---- brainstorm ------------------------------------------------------------

export const BRAINSTORM_PARAMS = ["theme", "constraints", "audience", "run_id", "offline"] as const;

export type BrainstormRequest = {
  theme: string | null;
  constraints: string[];
  audience: string | null;
  runId?: string;
  offline: boolean;
};

export function parseBrainstormRequest(raw: unknown): BrainstormRequest {
  const p = asParams(raw, BRAINSTORM_PARAMS);
  const runId = optString(p, "run_id", 64);
  if (runId !== undefined && !RUN_ID.test(runId)) throw new AgentError("invalid_input", "run_id may contain only letters, digits, '.', '_' and '-' (max 64)", { field: "run_id" });
  return {
    theme: optString(p, "theme", 200) ?? null,
    constraints: optStringList(p, "constraints", 10, 200) ?? [],
    audience: optString(p, "audience", 200) ?? null,
    ...(runId !== undefined ? { runId } : {}),
    offline: optBoolean(p, "offline") ?? false,
  };
}

function sameRequest(run: RunRecord, req: BrainstormRequest): boolean {
  return (
    run.theme === req.theme &&
    (run.audience ?? null) === req.audience &&
    JSON.stringify(run.constraints ?? []) === JSON.stringify(req.constraints)
  );
}

/**
 * パイプラインを実行する。run_id が既に成功済みの run を指すなら、モデルを呼ばずにその結果を返す（冪等）。
 * offline なら rss シードを取りに行かない。replaySeeds は監査用（CLI の --replay-seeds）でエージェントには公開しない。
 */
export async function brainstorm(raw: unknown, deps: RunDeps, extra: { replaySeeds?: Seed[] } = {}): Promise<AgentRunResult> {
  const req = parseBrainstormRequest(raw);
  if (req.runId) {
    const existing = deps.store.loadRuns().find((r) => r.run_id === req.runId && r.ideas.length > 0);
    if (existing) {
      if (!sameRequest(existing, req)) {
        throw new AgentError("run_id_conflict", `run_id ${req.runId} already exists with a different theme/constraints/audience; omit run_id or use a new one`, {
          field: "run_id",
          details: { existing: { theme: existing.theme, constraints: existing.constraints ?? [], audience: existing.audience ?? null } },
        });
      }
      return toAgentRunResult(existing, true);
    }
  }
  const { fetchFeed, ...rest } = deps;
  try {
    const result = await runBrainstorm(
      { theme: req.theme, constraints: req.constraints, audience: req.audience, ...(req.runId ? { runId: req.runId } : {}), ...extra },
      req.offline || !fetchFeed ? rest : { ...rest, fetchFeed },
    );
    return toAgentRunResult(result.record, false);
  } catch (e) {
    if (deps.signal?.aborted) throw new AgentError("aborted", "brainstorm was cancelled");
    if (e instanceof RunFailedError) {
      throw new AgentError("run_failed", e.message, { details: { run_id: e.record.run_id, warnings: toWarnings(e.record.errors) } });
    }
    throw e;
  }
}

// ---- search_ideas ----------------------------------------------------------

export const SEARCH_PARAMS = ["query", "theme", "tag", "status", "min_score", "run_id", "limit", "cursor"] as const;
const STATUSES: readonly IdeaStatus[] = ["pending", "accepted", "rejected"];
const DEFAULT_STATUSES: readonly IdeaStatus[] = ["pending", "accepted"];

function ideaText(i: IdeaRecord): string {
  const { title, summary, mechanism, who, cost, how, tags } = i.idea;
  return [title, summary, mechanism, who, cost, how, ...tags].join("\n").toLowerCase();
}

/** 新しい run から順、同じ run 内は生成順。カーソルは「最後に返した案の位置」で、追記されても後続ページがずれない。 */
export function searchIdeas(raw: unknown, store: HistoryStore): AgentSearchResult {
  const p = asParams(raw, SEARCH_PARAMS);
  const terms = (optString(p, "query", 200) ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const theme = optString(p, "theme", 200)?.toLowerCase();
  const tag = optString(p, "tag", 100);
  const runRef = optString(p, "run_id", 64);
  const minScore = optNumber(p, "min_score", 0, 1);
  const limit = optNumber(p, "limit", 1, 50, true) ?? 10;
  const statusList = optStringList(p, "status", 3, 20);
  if (statusList?.some((s) => !STATUSES.includes(s as IdeaStatus))) {
    throw new AgentError("invalid_input", `status items must be one of ${STATUSES.join(", ")}`, { field: "status" });
  }
  const statuses = new Set((statusList as IdeaStatus[] | undefined) ?? DEFAULT_STATUSES);
  const cursorRaw = optString(p, "cursor", 40);
  let cursor: [number, number] | null = null;
  if (cursorRaw !== undefined) {
    const m = /^(\d+)\.(\d+)$/.exec(cursorRaw);
    if (!m) throw new AgentError("invalid_input", "cursor must be a value returned as next_cursor", { field: "cursor" });
    cursor = [Number(m[1]), Number(m[2])];
  }

  const runs = store.loadRuns();
  const runId = runRef === undefined ? undefined : (resolveRunRef(runs, runRef, "run_id")?.run_id ?? runRef);
  const matches: { pos: [number, number]; run: RunRecord; idea: IdeaRecord }[] = [];
  for (let r = runs.length - 1; r >= 0; r--) {
    const run = runs[r]!;
    if (runId !== undefined && run.run_id !== runId) continue;
    if (theme !== undefined && !(run.theme ?? "").toLowerCase().includes(theme)) continue;
    run.ideas.forEach((idea, n) => {
      if (!statuses.has(idea.status)) return;
      if (tag !== undefined && !idea.idea.tags.includes(tag)) return;
      if (minScore !== undefined && (idea.scores?.total ?? -1) < minScore) return;
      if (terms.length > 0) {
        const text = ideaText(idea);
        if (!terms.every((t) => text.includes(t))) return;
      }
      matches.push({ pos: [r, n], run, idea });
    });
  }
  const after = cursor ? matches.filter(({ pos: [r, n] }) => r < cursor[0] || (r === cursor[0] && n > cursor[1])) : matches;
  const page = after.slice(0, limit);
  const last = page.at(-1);
  return {
    schema: SCHEMAS.search,
    total: matches.length,
    items: page.map((m) => toAgentSummary(m.run, m.idea)),
    next_cursor: after.length > limit && last ? `${last.pos[0]}.${last.pos[1]}` : null,
  };
}

// ---- get_idea --------------------------------------------------------------

export function getIdea(raw: unknown, store: HistoryStore): AgentIdeaDetail {
  const p = asParams(raw, ["idea_id"]);
  const ideaId = resolveIdeaRef(store, reqString(p, "idea_id", 120));
  const { run, idea } = store.findIdea(ideaId)!;
  return {
    schema: SCHEMAS.idea,
    idea: toAgentIdea(run.run_id, idea),
    provenance: {
      run_ts: run.ts,
      theme: run.theme,
      constraints: run.constraints ?? [],
      audience: run.audience ?? null,
      seeds: run.seeds,
      facets: run.facets,
      config_digest: run.config_digest,
    },
    reviews: store.loadReviews(ideaId).map((r) => ({ status: r.status, reason: r.reason ?? null, ts: r.ts })),
  };
}

// ---- review_idea -----------------------------------------------------------

export function reviewIdea(raw: unknown, store: HistoryStore): AgentReviewResult {
  const p = asParams(raw, ["idea_id", "verdict", "reason"]);
  const ideaId = resolveIdeaRef(store, reqString(p, "idea_id", 120));
  const verdict = reqString(p, "verdict", 10);
  if (verdict !== "accept" && verdict !== "reject") throw new AgentError("invalid_input", "verdict must be accept or reject", { field: "verdict" });
  const reason = optString(p, "reason", 500);
  const found = store.findIdea(ideaId)!;
  const updated = store.review(ideaId, verdict === "accept" ? "accepted" : "rejected", reason ? { reason } : {});
  return {
    schema: SCHEMAS.review,
    idea_id: ideaId,
    title: updated.idea.title,
    previous_status: found.idea.status,
    status: verdict === "accept" ? "accepted" : "rejected",
    reason: reason ?? null,
  };
}
