import assert from "node:assert/strict";
import { test } from "node:test";
import { checkConstraint, checkViability, combineScores, rankWithWildcard, type Scored } from "../src/layers/evaluator.ts";
import { extractJsonArray, generateIdeas, normalizeIdea, parseLabeledIdeas } from "../src/layers/generator.ts";
import type { ChatPrompt, Idea, LlmClient, LlmOptions } from "../src/harness/types.ts";

const idea = (over: Partial<Idea> = {}): Idea => ({
  title: "t", summary: "s", mechanism: "m", who: "older people", cost: "travel time", how: "ride along on patrol routes", tags: [], ...over,
});

test("viability requires who, cost and how", () => {
  assert.deepEqual(checkViability(idea()), { ok: true });
  assert.deepEqual(checkViability(idea({ who: "", how: " " })), { ok: false, missing: ["who", "how"] });
});

test("viability treats a cost that only names a category as missing", () => {
  for (const cost of ["time", "Psychological cost", "time / mental", "time cost, financial burden", "time and money", "zero", "None"]) {
    assert.deepEqual(checkViability(idea({ cost })), { ok: false, missing: ["cost"] }, cost);
  }
  for (const cost of ["late-night taxi fare, $40 each way", "printing cost and time cost", "travel time"]) assert.deepEqual(checkViability(idea({ cost })), { ok: true }, cost);
});

test("checkConstraint asks with thinking on and rejects only the ideas the model says do not fit", async () => {
  const seen: { prompt: ChatPrompt; options: LlmOptions }[] = [];
  const llm: LlmClient = {
    async complete(_model, prompt, options) {
      seen.push({ prompt, options });
      return `Here you go:\n[{"id":"a","violation":"stores each member's hours","fits":false},{"id":"b","violation":"none","fits":true},{"id":"c","violation":"","fits":false},{"id":"zz","violation":"x","fits":false}]`;
    },
  };
  const cand = (id: string) => ({ id, idea: idea({ title: id }), vector: [1], historySimilarity: 0 });
  const v = await checkConstraint(llm, "m", ["a", "b", "c"].map(cand), "keeps no personal data at all", { temperature: 0.9, maxTokens: 100 });
  assert.deepEqual([...v], [["a", "stores each member's hours"], ["c", "breaks the constraint"]]);
  assert.equal(seen[0]!.options.think, true);
  assert.match(seen[0]!.prompt.user, /<!-- step: constraint -->[\s\S]*keeps no personal data at all/);
  assert.equal((await checkConstraint(llm, "m", [], "x", { temperature: 0, maxTokens: 1 })).size, 0);
  assert.equal(seen.length, 1, "no call without candidates");
});

test("combineScores blends LLM novelty with distance from history", () => {
  const s = combineScores({ novelty: 1, feasibility: 0.5, impact: 0.5 }, 0.6, { novelty: 1, feasibility: 1, impact: 1 });
  assert.ok(Math.abs(s.novelty - 0.7) < 1e-9);
  assert.ok(Math.abs(s.total - (0.7 + 0.5 + 0.5) / 3) < 1e-9);
  assert.equal(combineScores(undefined, 0, { novelty: 1, feasibility: 0, impact: 0 }).total, 0.5);
});

const scored = (id: string, total: number, novelty: number, vector: number[]): Scored => ({
  id, idea: idea({ title: id }), vector, historySimilarity: 0, scores: { total, novelty, feasibility: 0, impact: 0 },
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
  const arr = extractJsonArray('Sure, here you go.\n```json\n[{"title":"A","summary":"x","tags":["t",1]}, {"foo":1}]\n```\nThat is all.');
  const ideas = arr.map(normalizeIdea);
  assert.equal(ideas[0]!.title, "A");
  assert.deepEqual(ideas[0]!.tags, ["t"]);
  assert.equal(ideas[1], null);
  assert.throws(() => extractJsonArray("no json here"));
});

const LABELED = `The existing ideas lean toward "change the display". Push toward physical mechanisms.

### 1. Shared drying sheds
During breaks in the rainy season, households with a dry barn lend it out as a drying shed. Free space is shown with tags on the village notice board.
Who: hill farmers curing persimmons during the rainy season
cost: 20% of the harvest thrown away to mold
- **How**: move the fruit into a dry barn during a sunny spell and dry it before it molds
Type: shared use, physical infrastructure

---

**"Tag board"**
Put a board at the village entrance where people only hang tags.
Who: older people living alone without a phone
Cost: time
How:
`;

test("parseLabeledIdeas reads the prompt's labelled blocks without a model and leaves missing labels empty", () => {
  const ideas = parseLabeledIdeas(LABELED);
  assert.equal(ideas.length, 2, "the preamble before the first heading is not an idea");
  assert.deepEqual(ideas[0], {
    title: "Shared drying sheds",
    summary: "During breaks in the rainy season, households with a dry barn lend it out as a drying shed.",
    mechanism: "Free space is shown with tags on the village notice board.",
    who: "hill farmers curing persimmons during the rainy season",
    cost: "20% of the harvest thrown away to mold",
    how: "move the fruit into a dry barn during a sunny spell and dry it before it molds",
    tags: ["shared use", "physical infrastructure"],
  });
  assert.equal(ideas[1]!.title, "Tag board");
  assert.equal(ideas[1]!.mechanism, "Put a board at the village entrance where people only hang tags.", "a one-sentence body is also the mechanism");
  assert.equal(ideas[1]!.how, "");
  assert.deepEqual(checkViability(ideas[1]!), { ok: false, missing: ["cost", "how"] });
  assert.deepEqual(parseLabeledIdeas("Text without a heading.\nWho: someone"), []);
  assert.equal(parseLabeledIdeas('### "Night parking" on vacant walls\nBody.')[0]!.title, '"Night parking" on vacant walls', "only quotes around the whole title are removed");
});

test("parseLabeledIdeas reads labels written inline after the body", () => {
  const [inline] = parseLabeledIdeas(
    "### Night-shift bus tokens\nRiders take a token at the last stop. The token becomes a seat on the next bus. Who: factory workers who miss the last bus after a night shift. Cost: 2 hours waiting at the station for the first train.  How: they ride home seated with the token. Type: physical token, reservation",
  );
  assert.deepEqual(inline, {
    title: "Night-shift bus tokens",
    summary: "Riders take a token at the last stop.",
    mechanism: "The token becomes a seat on the next bus.",
    who: "factory workers who miss the last bus after a night shift.",
    cost: "2 hours waiting at the station for the first train.",
    how: "they ride home seated with the token.",
    tags: ["physical token", "reservation"],
  });
  const [plain] = parseLabeledIdeas("### Idea\nHowever late they are, ask who: nobody knows.");
  assert.equal(plain!.mechanism, "However late they are, ask who: nobody knows.", "a word starting with a label name, or a label mid-sentence, is body text");
  assert.equal(plain!.who, "");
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
  assert.equal((await generateIdeas(llm("1. An idea that ignores the format. It never says whose cost or which cost."), "m", ctx, opts)).ideas[0]!.title, "A");
  assert.deepEqual(steps, ["generate", "structure"]);
});
