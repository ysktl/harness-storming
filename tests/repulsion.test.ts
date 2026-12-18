import assert from "node:assert/strict";
import { test } from "node:test";
import { HashEmbedder } from "../src/adapters/embedder.ts";
import { cosine, gate, saturatedClusters } from "../src/layers/repulsion.ts";

const emb = new HashEmbedder(512);
const v = (s: string) => emb.embedOne(s);

test("hash embedding: identical text is 1.0, unrelated text is low", () => {
  const a = "空き家を地域の共同倉庫として貸し出し、農家の保管コストを下げる";
  assert.ok(Math.abs(cosine(v(a), v(a)) - 1) < 1e-9);
  assert.ok(cosine(v(a), v("深夜の救急外来の待ち時間を色付きの札で可視化する")) < 0.3);
});

test("gate rejects items at or above the threshold against history", () => {
  const past = "空き家を地域の共同倉庫として貸し出し、農家の保管コストを下げる";
  const res = gate(
    [past, "深夜の救急外来の待ち時間を色付きの札で可視化する"].map((s) => ({ item: s, vector: v(s) })),
    [v(past)],
    0.82,
  );
  assert.equal(res[0]!.passed, false);
  assert.ok(res[0]!.maxSimilarity > 0.99);
  assert.equal(res[1]!.passed, true);
});

test("gate also repels duplicates inside the same batch, keeping the first", () => {
  const s = "図書館の相互貸借の仕組みで工具を貸し借りする";
  const res = gate([s, s].map((x) => ({ item: x, vector: v(x) })), [], 0.82);
  assert.deepEqual(res.map((r) => r.passed), [true, false]);
});

test("saturatedClusters returns large groups of similar ideas as the negative list", () => {
  const saas = ["業務管理を SaaS 化して月額課金する", "在庫管理を SaaS 化して月額課金する", "予約管理を SaaS 化して月額課金する", "顧客管理を SaaS 化して月額課金する"];
  const misc = ["渡り鳥の経路を使った郵便", "発酵食品の共同熟成庫"];
  const points = [...saas, ...misc].map((t, i) => ({ idea_id: `i${i}`, vector: v(t), title: t, tags: i < 4 ? ["SaaS化", "月額課金"] : ["その他"] }));
  const clusters = saturatedClusters(points, 0.5, 3);
  assert.equal(clusters.length, 1);
  assert.equal(clusters[0]!.size, 4);
  assert.match(clusters[0]!.label, /SaaS化/);
});
