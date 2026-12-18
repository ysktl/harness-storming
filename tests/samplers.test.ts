import assert from "node:assert/strict";
import { test } from "node:test";
import { Rng } from "../src/harness/rng.ts";
import { parseHarness } from "../src/harness/config.ts";
import { banditMultiplier, sampleFacets, statsKey } from "../src/layers/facet_sampler.ts";
import { parseFeedTitles, sampleSeeds } from "../src/layers/seed_sampler.ts";
import { tempConfig } from "./helpers.ts";

const { facets, seeds } = tempConfig();
const facetKey = (f: ReturnType<typeof sampleFacets>) => [f.target, f.intervention, f.constraint, f.operator].join("|");

test("same run_id draws the same seeds and facets", async () => {
  const a = await sampleSeeds(new Rng("r1").fork("seeds"), seeds);
  const b = await sampleSeeds(new Rng("r1").fork("seeds"), seeds);
  assert.deepEqual(a, b);
  assert.deepEqual(sampleFacets(new Rng("r1"), facets, {}, []), sampleFacets(new Rng("r1"), facets, {}, []));
});

test("different run_ids spread over the facet space", () => {
  const keys = new Set(Array.from({ length: 30 }, (_, i) => facetKey(sampleFacets(new Rng(`run-${i}`), facets, {}, []))));
  assert.ok(keys.size >= 28, `only ${keys.size} distinct facet combinations out of 30`);
});

test("offline sampling never uses rss sources and returns sample_k seeds from distinct sources", async () => {
  for (let i = 0; i < 20; i++) {
    const s = await sampleSeeds(new Rng(`off-${i}`), seeds);
    assert.equal(s.length, seeds.sample_k);
    assert.ok(s.every((x) => x.kind !== "rss"));
    assert.equal(new Set(s.map((x) => x.source)).size, s.length);
  }
});

test("online sampling takes min_live_seeds from rss", async () => {
  const s = await sampleSeeds(new Rng("on"), seeds, { fetchFeed: async () => ["Headline A", "Headline B"] });
  assert.ok(s.filter((x) => x.kind === "rss").length >= seeds.min_live_seeds);
  assert.equal(s.length, seeds.sample_k);
});

test("failing feeds fall back to static sources with a warning", async () => {
  const warnings: string[] = [];
  const s = await sampleSeeds(new Rng("down"), seeds, {
    fetchFeed: async () => {
      throw new Error("ECONNREFUSED");
    },
    onWarning: (m) => warnings.push(m),
  });
  assert.equal(s.length, seeds.sample_k);
  assert.ok(s.every((x) => x.kind !== "rss"));
  assert.ok(warnings.length > 0);
});

test("parseFeedTitles reads RSS items and Atom entries, skipping the channel title", () => {
  const rss = `<rss><channel><title>Feed</title><item><title><![CDATA[First &amp; second]]></title></item><item><title>Third &#x2014;</title></item></channel></rss>`;
  assert.deepEqual(parseFeedTitles(rss), ["First & second", "Third —"]);
  const atom = `<feed><title>F</title><entry><title type="html">Atom item</title></entry></feed>`;
  assert.deepEqual(parseFeedTitles(atom), ["Atom item"]);
});

test("bandit multiplier rewards good facet values and is clamped", () => {
  assert.equal(banditMultiplier(undefined), 1);
  assert.ok(banditMultiplier({ trials: 10, reward: 9 }) > 1.5);
  assert.ok(banditMultiplier({ trials: 10, reward: 0 }) < 0.5);
  assert.equal(banditMultiplier({ trials: 1000, reward: 0 }), 0.25);
  assert.equal(banditMultiplier({ trials: 0, reward: 1000 }), 1);
});

test("bandit stats shift facet draws toward rewarded values", () => {
  const favored = facets.operator[0]!.value;
  const stats = Object.fromEntries(
    facets.operator.map((v) => [statsKey("operator", v.value), v.value === favored ? { trials: 20, reward: 20 } : { trials: 20, reward: 0 }]),
  );
  let hits = 0;
  for (let i = 0; i < 200; i++) if (sampleFacets(new Rng(`b-${i}`), facets, stats, []).operator === favored) hits++;
  assert.ok(hits > 60, `favored operator drawn ${hits}/200`);
});

test("temperature above the ceiling is rejected at config load", () => {
  const base = tempConfig().harness;
  assert.throws(() => parseHarness({ ...base, temperature: 1.5 }), /temperature/);
});
