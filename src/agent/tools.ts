/**
 * エージェント向けツール定義（名前・説明・JSON Schema・実行）。pi 拡張と CLI はこれを薄く包むだけにする。
 * プロトコル非依存なので、MCP アダプタを足すときもこの配列をそのまま公開できる。
 */
import type { RunDeps } from "../harness/runner.ts";
import type { Permission } from "../harness/types.ts";
import type { HistoryStore } from "../storage/history.ts";
import { type Actor, authorize } from "./authz.ts";
import { AgentError, type AgentErrorResult, toErrorResult } from "./contract.ts";
import { brainstorm, getIdea, reviewIdea, searchIdeas } from "./usecases.ts";

export type ToolEnv = {
  store: HistoryStore;
  /** 呼び出し元の principal。pi のツールでは常に agent。 */
  actor: Actor;
  /** brainstorm だけが使う。読み取り系ツールではモデルも埋め込みも作らない。 */
  runDeps: () => RunDeps;
};

export type AgentTool = {
  name: string;
  label: string;
  description: string;
  guidelines: string[];
  /** true なら履歴を変えず、モデルも外部通信も使わない。 */
  readOnly: boolean;
  /** 実行に必要な権限（config/rbac.yaml）。 */
  permission: Permission;
  parameters: Record<string, unknown>;
  run(params: unknown, env: ToolEnv): Promise<object>;
};

export type ToolOutcome = { ok: true; result: object } | { ok: false; result: AgentErrorResult };

const STATUS_ENUM = { type: "string", enum: ["pending", "accepted", "rejected"] };
const IDEA_ID = {
  type: "string",
  description: "idea_id as returned by brainstorm or search_ideas (\"<run_id>:3\"). Short forms are accepted: a unique run_id prefix (\"9de84901:3\") or the newest run (\"latest:3\").",
};

export const AGENT_TOOLS: readonly AgentTool[] = [
  {
    name: "brainstorm",
    label: "Brainstorm",
    description: [
      "Generate new ideas with the 4-layer pipeline (external seeds, orthogonal facets, repulsion against every past idea, scoring plus one wildcard).",
      "Use it only when new ideas are needed; to reuse past ideas call search_ideas first.",
      "Cost: several LLM calls, typically 1-5 minutes. Side effects: appends the run (all candidates, scores, rejection reasons) to the history and updates facet statistics.",
      "Returns JSON (schema brainstorm.run.v1) with run_id and the selected ideas; each has idea_id, content (title, summary, mechanism, who, cost, how, tags) and evaluation (model-estimated scores in 0..1, similarity to history, wildcard flag).",
      "Calling again with an existing run_id returns the stored result without new model calls.",
    ].join(" "),
    guidelines: [
      "Omit theme for a fully automatic run. If the user's request is very broad, narrow it into a theme of a few words instead of passing the whole request.",
      "Put hard requirements in constraints and the intended users in audience. goals, idea_count, avoid and prefer are rejected as unsupported_option; fold soft preferences into theme.",
      "Estimated scores are model judgments, not facts. Present them as estimates.",
    ],
    readOnly: false,
    permission: "run",
    parameters: {
      type: "object",
      properties: {
        theme: { type: "string", maxLength: 200, description: "Short theme, e.g. \"local transport\". Omit for a fully automatic run; do not pass an empty string." },
        constraints: {
          type: "array",
          maxItems: 10,
          items: { type: "string", maxLength: 200 },
          description: "Hard requirements every idea must meet, e.g. [\"no smartphone required\", \"budget under 100k JPY\"]. Passed to the generator as must-haves.",
        },
        audience: { type: "string", maxLength: 200, description: "Who the ideas are for, e.g. \"elderly people living alone\"." },
        run_id: {
          type: "string",
          pattern: "^[A-Za-z0-9._-]{1,64}$",
          description: "Optional id for this request. Reusing an id with the same theme/constraints/audience returns the stored result (idempotent); with different inputs it fails with run_id_conflict.",
        },
        offline: { type: "boolean", description: "If true, do not fetch RSS seeds (no network for seeds; models are still called)." },
      },
      additionalProperties: false,
    },
    run: (params, env) => brainstorm(params, env.runDeps(), env.actor),
  },
  {
    name: "search_ideas",
    label: "Search ideas",
    description: [
      "Search past brainstorm ideas in the local history. Read-only: no model calls, no network.",
      "All filters are combined with AND. By default returns pending and accepted ideas, newest run first, 10 per page.",
      "Returns JSON (schema brainstorm.search.v1): total, items (idea_id, title, summary, tags, status, estimated_total) and next_cursor.",
    ].join(" "),
    guidelines: [
      "Before calling brainstorm, call search_ideas to check whether suitable ideas already exist.",
      "Use get_idea for the full text and provenance of a result; search results are summaries.",
    ],
    readOnly: true,
    permission: "read",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", maxLength: 200, description: "Keywords (space separated, all must match, case-insensitive) over title, summary, mechanism, who, cost, how and tags." },
        theme: { type: "string", maxLength: 200, description: "Substring of the run theme." },
        tag: { type: "string", maxLength: 100, description: "Exact tag." },
        status: { type: "array", items: STATUS_ENUM, maxItems: 3, description: "Statuses to include. Default [\"pending\", \"accepted\"]. Add \"rejected\" to include repelled, non-viable and unselected candidates." },
        min_score: { type: "number", minimum: 0, maximum: 1, description: "Minimum model-estimated total score. Unscored ideas are excluded when set." },
        run_id: { type: "string", maxLength: 64, description: "Only ideas from this run. Accepts a unique prefix or \"latest\"." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Page size, default 10." },
        cursor: { type: "string", description: "next_cursor from the previous page." },
      },
      additionalProperties: false,
    },
    run: async (params, env) => searchIdeas(params, env.store),
  },
  {
    name: "get_idea",
    label: "Get idea",
    description: [
      "Get one idea by idea_id with its full content, model-estimated scores, similarity to history, rejection reason,",
      "and provenance (run theme, constraints, audience, seeds, facets, config digest) plus the human review log. Read-only.",
      "Returns JSON (schema brainstorm.idea.v1).",
    ].join(" "),
    guidelines: [],
    readOnly: true,
    permission: "read",
    parameters: { type: "object", properties: { idea_id: IDEA_ID }, required: ["idea_id"], additionalProperties: false },
    run: async (params, env) => getIdea(params, env.store),
  },
  {
    name: "review_idea",
    label: "Review idea",
    description: [
      "Record a human verdict (accept or reject) on an idea, with an optional short reason. Appends to the history; no model calls.",
      "The first accept of an idea rewards the facets of its run, so future runs favor them. Repeating the same verdict does not add reward again.",
      "Returns JSON (schema brainstorm.review.v1).",
    ].join(" "),
    guidelines: ["Call review_idea only to record a verdict the user actually gave; do not accept or reject ideas on your own judgment."],
    readOnly: false,
    permission: "review",
    parameters: {
      type: "object",
      properties: {
        idea_id: IDEA_ID,
        verdict: { type: "string", enum: ["accept", "reject"] },
        reason: { type: "string", maxLength: 500, description: "Optional short reason in the user's words." },
      },
      required: ["idea_id", "verdict"],
      additionalProperties: false,
    },
    run: async (params, env) => reviewIdea(params, env.store, env.actor),
  },
];

export function findTool(name: string): AgentTool | undefined {
  return AGENT_TOOLS.find((t) => t.name === name);
}

/** ツールを実行し、AgentError を契約どおりのエラー結果に変える。想定外の例外はそのまま投げる。 */
export async function runTool(tool: AgentTool, params: unknown, env: ToolEnv): Promise<ToolOutcome> {
  try {
    authorize(env.actor, tool.permission);
    return { ok: true, result: await tool.run(params, env) };
  } catch (e) {
    if (e instanceof AgentError) return { ok: false, result: toErrorResult(e) };
    throw e;
  }
}
