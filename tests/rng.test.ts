import assert from "node:assert/strict";
import { test } from "node:test";
import { Rng } from "../src/harness/rng.ts";

const seq = (r: Rng, n = 8) => Array.from({ length: n }, () => r.next());

test("same run_id yields the same sequence", () => {
  assert.deepEqual(seq(new Rng("run-a")), seq(new Rng("run-a")));
});

test("different run_ids yield different sequences", () => {
  assert.notDeepEqual(seq(new Rng("run-a")), seq(new Rng("run-b")));
});

test("forks are independent of how much the parent stream was consumed", () => {
  const a = new Rng("x");
  const b = new Rng("x");
  seq(b, 100);
  assert.deepEqual(seq(a.fork("facets")), seq(b.fork("facets")));
  assert.notDeepEqual(seq(a.fork("facets")), seq(a.fork("seeds")));
});

test("next() stays in [0, 1)", () => {
  const r = new Rng("range");
  for (let i = 0; i < 10_000; i++) {
    const v = r.next();
    assert.ok(v >= 0 && v < 1);
  }
});

test("weightedPick never picks zero-weight items and roughly follows weights", () => {
  const r = new Rng("weights");
  const counts = { a: 0, b: 0, z: 0 };
  for (let i = 0; i < 6000; i++) {
    counts[r.weightedPick([{ value: "a", weight: 1 }, { value: "b", weight: 2 }, { value: "z", weight: 0 }]) as "a" | "b" | "z"]++;
  }
  assert.equal(counts.z, 0);
  assert.ok(counts.b / counts.a > 1.7 && counts.b / counts.a < 2.3, `ratio ${counts.b / counts.a}`);
});

test("sampleWeighted samples without replacement", () => {
  const out = new Rng("swr").sampleWeighted([1, 2, 3, 4, 5], () => 1, 5);
  assert.deepEqual([...out].sort(), [1, 2, 3, 4, 5]);
});
