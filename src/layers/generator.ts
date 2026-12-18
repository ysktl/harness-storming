import { readFileSync } from "node:fs";
import type { ChatPrompt, FacetDraw, Idea, LlmClient, LlmOptions, Seed } from "../harness/types.ts";

export type PromptName = "generate" | "structure" | "critic" | "evaluate";

const PROMPT_DIR = new URL("../prompts/", import.meta.url);

/** プロンプトテンプレートを読み、{{var}} を 1 パスで置換して system / user に分ける。 */
export function renderPrompt(name: PromptName, vars: Record<string, string>): ChatPrompt {
  const raw = readFileSync(new URL(`${name}.md`, PROMPT_DIR), "utf8");
  const filled = raw.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined) throw new Error(`prompt ${name}: missing variable ${k}`);
    return v;
  });
  const marker = /^<!-- step: \w+ -->\n?/.exec(filled)?.[0] ?? "";
  const m = /^# system\n([\s\S]*?)\n# user\n([\s\S]*)$/m.exec(filled.slice(marker.length));
  if (!m) throw new Error(`prompt ${name}: expected '# system' and '# user' sections`);
  // マーカーは user 側に残す（モック LLM がステップ判定に使う。実モデルには無害な HTML コメント）。
  return { system: m[1]!.trim(), user: `${marker}${m[2]!.trim()}` };
}

export function formatSeeds(seeds: readonly Seed[]): string {
  return seeds.map((s) => `- [${s.source}] ${s.text}`).join("\n");
}

export function formatList(items: readonly string[]): string {
  return items.length > 0 ? items.map((s) => `- ${s}`).join("\n") : "- （なし）";
}

/** LLM 出力から JSON 配列部分を取り出してパースする。コードフェンスや前置きを許容する。 */
export function extractJsonArray(text: string): unknown[] {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced ? fenced[1]! : text;
  const start = body.indexOf("[");
  const end = body.lastIndexOf("]");
  if (start < 0 || end <= start) throw new Error("no JSON array in model output");
  const parsed: unknown = JSON.parse(body.slice(start, end + 1));
  if (!Array.isArray(parsed)) throw new Error("model output is not a JSON array");
  return parsed;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** 構造化出力の 1 要素を Idea に正規化する。title も summary も無いものは捨てる。 */
export function normalizeIdea(raw: unknown): Idea | null {
  if (typeof raw !== "object" || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const title = asString(o.title);
  const summary = asString(o.summary);
  if (!title && !summary) return null;
  return {
    title: title || summary.slice(0, 20),
    summary: summary || title,
    mechanism: asString(o.mechanism),
    who: asString(o.who),
    cost: asString(o.cost),
    how: asString(o.how),
    tags: Array.isArray(o.tags) ? o.tags.map(asString).filter(Boolean).slice(0, 6) : [],
  };
}

export type DivergeContext = {
  theme: string | null;
  constraints: readonly string[];
  audience: string | null;
  seeds: Seed[];
  facets: FacetDraw;
  n: number;
};

/** 依頼者のハード条件。発散軸より優先されることをプロンプト上で明示する。 */
function formatRequirements(ctx: DivergeContext): string {
  const lines = [`- 想定利用者: ${ctx.audience ?? "（指定なし）"}`, "- 必須条件:", ...(ctx.constraints.length > 0 ? ctx.constraints.map((c) => `  - ${c}`) : ["  - （なし）"])];
  return lines.join("\n");
}

function divergeVars(ctx: DivergeContext): Record<string, string> {
  return {
    n: String(ctx.n),
    theme: ctx.theme ?? "（指定なし。外部シードと発散軸から自由に課題を設定してよい）",
    seeds: formatSeeds(ctx.seeds),
    target: ctx.facets.target,
    intervention: ctx.facets.intervention,
    constraint: ctx.facets.constraint,
    operator: ctx.facets.operator,
    anti_patterns: formatList(ctx.facets.anti_patterns),
    requirements: formatRequirements(ctx),
  };
}

export type Generated = { freeText: string; ideas: Idea[] };

async function structure(llm: LlmClient, model: string, freeText: string, opts: LlmOptions): Promise<Idea[]> {
  // 構造化は抽出作業なので温度を下げる。
  const out = await llm.complete(model, renderPrompt("structure", { free_text: freeText }), { ...opts, temperature: 0.2 });
  return extractJsonArray(out).map(normalizeIdea).filter((i): i is Idea => i !== null);
}

/** 自由記述で発散 → 別呼び出しで JSON 構造化。 */
export async function generateIdeas(llm: LlmClient, model: string, ctx: DivergeContext, opts: LlmOptions): Promise<Generated> {
  const freeText = await llm.complete(model, renderPrompt("generate", divergeVars(ctx)), opts);
  return { freeText, ideas: await structure(llm, model, freeText, opts) };
}

/** 多様性不足時の追加発散。既出案の型を避けるよう critic プロンプトで押し出す。 */
export async function criticDiverge(
  llm: LlmClient,
  model: string,
  ctx: DivergeContext,
  existing: readonly Idea[],
  opts: LlmOptions,
): Promise<Generated> {
  const vars = { ...divergeVars(ctx), existing: formatList(existing.map((i) => `${i.title}: ${i.summary}`)) };
  const freeText = await llm.complete(model, renderPrompt("critic", vars), opts);
  return { freeText, ideas: await structure(llm, model, freeText, opts) };
}
