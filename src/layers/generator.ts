import { readFileSync } from "node:fs";
import type { ChatPrompt, FacetDraw, Idea, LlmClient, LlmOptions, Seed } from "../harness/types.ts";

export type PromptName = "generate" | "structure" | "critic" | "evaluate" | "constraint";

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
  return items.length > 0 ? items.map((s) => `- ${s}`).join("\n") : "- (none)";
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
    title: title || summary.slice(0, TITLE_FALLBACK_CHARS),
    summary: summary || title,
    mechanism: asString(o.mechanism),
    who: asString(o.who),
    cost: asString(o.cost),
    how: asString(o.how),
    tags: Array.isArray(o.tags) ? o.tags.map(asString).filter(Boolean).slice(0, 6) : [],
  };
}

/** 見出しも要約も無いときに要約の先頭から切り出すタイトルの長さ。 */
const TITLE_FALLBACK_CHARS = 60;

/** 生成プロンプトが求めるラベル行。大文字小文字、太字・箇条書きの記号も受け付ける。 */
const LABELS = { who: "who", cost: "cost", how: "how", type: "tags" } as const;
const LABEL_NAMES = "Who|Cost|How|Type";
const LABEL_LINE = new RegExp(`^[-*\\s]*\\**\\s*(${LABEL_NAMES})\\s*\\**\\s*:\\s*\\**\\s*(.*?)\\s*$`, "i");
const HEADING = /^(?:#{2,4}\s+(.+?)|\*\*(.+?)\*\*)\s*#*\s*$/;
/**
 * 本文の途中に続けて書かれたラベル（"…reduces it. Who: …. Cost: …"）の手前。文の切れ目と空白の後だけを見る。
 * 文中の "how:" を拾わないよう、ここでは大文字始まりのラベルだけを認める。
 */
const INLINE_LABEL = new RegExp(`(?<=[.!?)"'\u201d]\\s+)(?=\\**(?:${LABEL_NAMES})\\**\\s*:)`, "g");

function cleanHeading(text: string): string {
  return text
    .replace(/\*\*/g, "")
    .replace(/^(?:idea\s*)?\d+\s*[.:)]\s*/i, "")
    .replace(/^"([^"]*)"$|^\u201c([^\u201c\u201d]*)\u201d$/, "$1$2")
    .trim();
}

/** 本文の先頭の 1 文。要約として使う。 */
function firstSentence(text: string): string {
  const m = /^.*?[.!?]["')\]\u201d]*(?=\s|$)/.exec(text);
  return (m ? m[0] : text).trim();
}

/**
 * 生成プロンプトの形（`### 案名`・本文・`Who:`/`Cost:`/`How:`/`Type:` の行）で書かれた自由記述を、モデルを呼ばずに Idea にする。
 * 思考を有効にした qwen3 はラベルを改行せず本文に続けて書くことがあるので、文の切れ目の後のラベルでも行を分ける。
 * ラベル行が無い・空の値は空文字のまま返す（成立条件チェックで落ちる。推測で埋めない）。
 * 見出しが 1 つも無ければ空配列を返し、呼び出し側がモデルでの構造化に切り替える。
 */
export function parseLabeledIdeas(freeText: string): Idea[] {
  const ideas: Idea[] = [];
  let cur: { title: string; body: string[]; fields: Partial<Record<(typeof LABELS)[keyof typeof LABELS], string>> } | null = null;
  const flush = () => {
    if (!cur) return;
    const body = cur.body.join(" ").trim();
    const summary = firstSentence(body);
    const rest = body.slice(summary.length).trim();
    if (cur.title || body) {
      ideas.push({
        title: cur.title || summary.slice(0, TITLE_FALLBACK_CHARS),
        summary: summary || cur.title,
        mechanism: rest || body,
        who: cur.fields.who ?? "",
        cost: cur.fields.cost ?? "",
        how: cur.fields.how ?? "",
        tags: (cur.fields.tags ?? "").split(/[,;/]/).map((t) => t.replace(/^[#"']+|["']+$/g, "").trim()).filter(Boolean).slice(0, 6),
      });
    }
    cur = null;
  };
  for (const raw of freeText.split("\n").flatMap((l) => l.split(INLINE_LABEL))) {
    const line = raw.trim();
    const heading = HEADING.exec(line);
    if (heading && !LABEL_LINE.test(line)) {
      flush();
      cur = { title: cleanHeading(heading[1] ?? heading[2] ?? ""), body: [], fields: {} };
      continue;
    }
    if (!cur || line === "" || /^(?:-{3,}|\*{3,}|```.*)$/.test(line)) continue;
    const label = LABEL_LINE.exec(line);
    if (label) cur.fields[LABELS[label[1]!.toLowerCase() as keyof typeof LABELS]] = label[2]!.replace(/\*\*/g, "").trim();
    else cur.body.push(line);
  }
  flush();
  return ideas;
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
  const lines = [`- Intended users: ${ctx.audience ?? "(not specified)"}`, "- Required conditions:", ...(ctx.constraints.length > 0 ? ctx.constraints.map((c) => `  - ${c}`) : ["  - (none)"])];
  return lines.join("\n");
}

function divergeVars(ctx: DivergeContext): Record<string, string> {
  return {
    n: String(ctx.n),
    theme: ctx.theme ?? "(not specified; you may set the problem freely from the external seeds and divergence axes)",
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

/**
 * 自由記述を構造化する。プロンプトの形で書かれていればコードで読み取り、モデルを呼ばない
 * （小さいモデルに写させると、案を重複させたり書いていない値を補ったりし、長い出力は max_tokens で途切れる）。
 * 形に従っていない出力だけをモデルで構造化する。
 */
async function structure(llm: LlmClient, model: string, freeText: string, opts: LlmOptions): Promise<Idea[]> {
  const parsed = parseLabeledIdeas(freeText);
  if (parsed.length > 0) return parsed;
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
