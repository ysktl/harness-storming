import assert from "node:assert/strict";
import { test } from "node:test";
import { checkViability, combineScores, rankWithWildcard, type Scored } from "../src/layers/evaluator.ts";
import { extractJsonArray, generateIdeas, normalizeIdea, parseLabeledIdeas } from "../src/layers/generator.ts";
import type { ChatPrompt, Idea, LlmClient } from "../src/harness/types.ts";

const idea = (over: Partial<Idea> = {}): Idea => ({
  title: "t", summary: "s", mechanism: "m", who: "高齢者", cost: "移動時間", how: "巡回に相乗り", tags: [], ...over,
});

test("viability requires who, cost and how", () => {
  assert.deepEqual(checkViability(idea()), { ok: true });
  assert.deepEqual(checkViability(idea({ who: "", how: " " })), { ok: false, missing: ["who", "how"] });
});

test("viability treats a cost that only names a category as missing", () => {
  for (const cost of ["時間", "心理的コスト", "時間・心理", "時間的コスト、金銭的負担", "ゼロ"]) {
    assert.deepEqual(checkViability(idea({ cost })), { ok: false, missing: ["cost"] }, cost);
  }
  for (const cost of ["深夜のタクシー代 片道 4,000 円", "印刷コスト・時間コスト", "移動時間"]) assert.deepEqual(checkViability(idea({ cost })), { ok: true }, cost);
});

test("combineScores blends LLM novelty with distance from history", () => {
  const s = combineScores({ novelty: 1, feasibility: 0.5, impact: 0.5 }, 0.6, { novelty: 1, feasibility: 1, impact: 1 });
  assert.ok(Math.abs(s.novelty - 0.7) < 1e-9);
  assert.ok(Math.abs(s.total - (0.7 + 0.5 + 0.5) / 3) < 1e-9);
  assert.equal(combineScores(undefined, 0, { novelty: 1, feasibility: 0, impact: 0 }).total, 0.5);
});

const scored = (id: string, total: number, novelty: number, vector: number[]): Scored => ({
  id, idea: idea({ title: id }), vector, maxSimilarity: 0, scores: { total, novelty, feasibility: 0, impact: 0 },
});

test("rankWithWildcard picks top_k by total and a novel, distant wildcard from the rest", () => {
  const pool = [
    scored("a", 0.9, 0.2, [1, 0, 0]),
    scored("b", 0.8, 0.2, [0.9, 0.1, 0]),
    scored("c", 0.7, 0.9, [1, 0, 0]),   // novel but identical direction to a
    scored("d", 0.3, 0.8, [0, 0, 1]),   // novel and far from picks
    scored("e", 0.2, 0.1, [0, 1, 0]),
  ];
  const sel = rankWithWildcard(pool, 2, 1);
  assert.deepEqual(sel.top.map((s) => s.id), ["a", "b"]);
  assert.deepEqual(sel.wildcards.map((s) => s.id), ["d"]);
  assert.equal(sel.rest.length, 2);
});

test("rankWithWildcard copes with fewer candidates than slots", () => {
  const sel = rankWithWildcard([scored("a", 0.5, 0.5, [1])], 3, 1);
  assert.equal(sel.top.length, 1);
  assert.equal(sel.wildcards.length, 0);
});

test("extractJsonArray tolerates fences and chatter; normalizeIdea drops empty items", () => {
  const arr = extractJsonArray('はい、どうぞ。\n```json\n[{"title":"A","summary":"x","tags":["t",1]}, {"foo":1}]\n```\n以上');
  const ideas = arr.map(normalizeIdea);
  assert.equal(ideas[0]!.title, "A");
  assert.deepEqual(ideas[0]!.tags, ["t"]);
  assert.equal(ideas[1], null);
  assert.throws(() => extractJsonArray("no json here"));
});

const LABELED = `既出案は「表示を変える」型に偏っている。物理的な仕組みに寄せる。

### 1. 干し場の相互貸し
梅雨の晴れ間に、乾いた納屋を持つ家が干し場を貸す。空き具合は集落の掲示板に札で示す。
誰の: 梅雨どきに干し柿を仕込む山間の農家
どのコスト：カビで捨てる収穫の 2 割
- **どう**: 晴れ間に乾いた納屋へ移し、カビる前に乾かす
型: 共同利用、物理インフラ

---

**「札の掲示板」**
集落の入口に札を掛けるだけの掲示板を置く。
誰の: 電話を持たない一人暮らしの高齢者
どのコスト: 時間
どう:
`;

test("parseLabeledIdeas reads the prompt's labelled blocks without a model and leaves missing labels empty", () => {
  const ideas = parseLabeledIdeas(LABELED);
  assert.equal(ideas.length, 2, "the preamble before the first heading is not an idea");
  assert.deepEqual(ideas[0], {
    title: "干し場の相互貸し",
    summary: "梅雨の晴れ間に、乾いた納屋を持つ家が干し場を貸す。",
    mechanism: "空き具合は集落の掲示板に札で示す。",
    who: "梅雨どきに干し柿を仕込む山間の農家",
    cost: "カビで捨てる収穫の 2 割",
    how: "晴れ間に乾いた納屋へ移し、カビる前に乾かす",
    tags: ["共同利用", "物理インフラ"],
  });
  assert.equal(ideas[1]!.title, "札の掲示板");
  assert.equal(ideas[1]!.mechanism, "集落の入口に札を掛けるだけの掲示板を置く。", "a one-sentence body is also the mechanism");
  assert.equal(ideas[1]!.how, "");
  assert.deepEqual(checkViability(ideas[1]!), { ok: false, missing: ["cost", "how"] });
  assert.deepEqual(parseLabeledIdeas("見出しのない文章。\n誰の: だれか"), []);
  assert.equal(parseLabeledIdeas("### 空き家の壁に「夜間パーキング」\n本文。")[0]!.title, "空き家の壁に「夜間パーキング」", "only brackets around the whole title are removed");
});

test("parseLabeledIdeas reads labels written inline after the body", () => {
  const [inline] = parseLabeledIdeas(
    "### 夜勤バスの札\n終点で札を受け取る。札が次の便の席になる。誰の: 夜勤明けに終バスを逃す工場の作業員。どのコスト：始発まで駅で待つ 2 時間。 どう: 札の席で座って帰れる。型: 物理トークン、予約",
  );
  assert.deepEqual(inline, {
    title: "夜勤バスの札",
    summary: "終点で札を受け取る。",
    mechanism: "札が次の便の席になる。",
    who: "夜勤明けに終バスを逃す工場の作業員。",
    cost: "始発まで駅で待つ 2 時間。",
    how: "札の席で座って帰れる。",
    tags: ["物理トークン", "予約"],
  });
  assert.equal(parseLabeledIdeas("### 案\nどうしても乗り遅れる人の話。誰の:だれか")[0]!.mechanism, "どうしても乗り遅れる人の話。", "a word starting with a label name is body text");
});

test("generateIdeas structures labelled output in code and asks the model only for free text it cannot read", async () => {
  const steps: string[] = [];
  const llm = (diverge: string): LlmClient => ({
    async complete(_model: string, prompt: ChatPrompt) {
      const step = /step: (\w+)/.exec(prompt.user)![1]!;
      steps.push(step);
      return step === "structure" ? JSON.stringify([{ title: "A", summary: "x", who: "w", cost: "c c", how: "h" }]) : diverge;
    },
  });
  const ctx = { theme: null, constraints: [], audience: null, seeds: [], facets: { target: "t", intervention: "i", constraint: "c", operator: "o", anti_patterns: [] }, n: 2 };
  const opts = { temperature: 0.9, maxTokens: 100 };
  assert.equal((await generateIdeas(llm(LABELED), "m", ctx, opts)).ideas.length, 2);
  assert.deepEqual(steps, ["generate"]);
  steps.length = 0;
  assert.equal((await generateIdeas(llm("1. 形を無視した案。誰の・どのコストも書いていない。"), "m", ctx, opts)).ideas[0]!.title, "A");
  assert.deepEqual(steps, ["generate", "structure"]);
});
