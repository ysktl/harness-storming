import assert from "node:assert/strict";
import { test } from "node:test";
import { checkViability, combineScores, rankWithWildcard, type Scored } from "../src/layers/evaluator.ts";
import { extractJsonArray, normalizeIdea } from "../src/layers/generator.ts";
import type { Idea } from "../src/harness/types.ts";

const idea = (over: Partial<Idea> = {}): Idea => ({
  title: "t", summary: "s", mechanism: "m", who: "高齢者", cost: "移動時間", how: "巡回に相乗り", tags: [], ...over,
});

test("viability requires who, cost and how", () => {
  assert.deepEqual(checkViability(idea()), { ok: true });
  assert.deepEqual(checkViability(idea({ who: "", how: " " })), { ok: false, missing: ["who", "how"] });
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
