import assert from "node:assert/strict";
import { test } from "node:test";
import { HashEmbedder } from "../src/adapters/embedder.ts";
import { cosine, gate, saturatedClusters } from "../src/layers/repulsion.ts";

const emb = new HashEmbedder(512);
const v = (s: string) => emb.embedOne(s);

test("hash embedding: identical text is 1.0, unrelated text is low", () => {
  const a = "rent vacant houses out as shared community warehouses to cut farmers' storage costs";
  assert.ok(Math.abs(cosine(v(a), v(a)) - 1) < 1e-9);
  assert.ok(cosine(v(a), v("show late-night emergency room waiting times with colored tags")) < 0.3);
});

test("gate rejects items at or above the threshold against history", () => {
  const past = "rent vacant houses out as shared community warehouses to cut farmers' storage costs";
  const res = gate(
    [past, "show late-night emergency room waiting times with colored tags"].map((s) => ({ item: s, vector: v(s) })),
    [v(past)],
    0.82,
  );
  assert.equal(res[0]!.passed, false);
  assert.ok(res[0]!.maxSimilarity > 0.99);
  assert.equal(res[1]!.passed, true);
});

test("gate also repels duplicates inside the same batch, keeping the first", () => {
  const s = "lend and borrow tools through an interlibrary-loan style system";
  const res = gate([s, s].map((x) => ({ item: x, vector: v(x) })), [], 0.82);
  assert.deepEqual(res.map((r) => r.passed), [true, false]);
});

test("gate reports similarity to history apart from the in-batch similarity that decides rejection", () => {
  const s = "lend and borrow tools through an interlibrary-loan style system";
  const res = gate([s, s].map((x) => ({ item: x, vector: v(x) })), [], 0.82);
  assert.ok(res[1]!.maxSimilarity > 0.99);
  assert.deepEqual(res.map((r) => r.historySimilarity), [0, 0]);
});

test("saturatedClusters returns large groups of similar ideas as the negative list", () => {
  const saas = ["turn business management into a SaaS with a monthly fee", "turn inventory management into a SaaS with a monthly fee", "turn booking management into a SaaS with a monthly fee", "turn customer management into a SaaS with a monthly fee"];
  const misc = ["mail delivery along migratory bird routes", "a shared aging cellar for fermented foods"];
  const points = [...saas, ...misc].map((t, i) => ({ idea_id: `i${i}`, vector: v(t), title: t, tags: i < 4 ? ["SaaS", "monthly fee"] : ["other"] }));
  const clusters = saturatedClusters(points, 0.5, 3);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.size, 4);
  assert.match(clusters[0]!.label, /SaaS/);
});
