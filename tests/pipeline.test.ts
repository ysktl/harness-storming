import assert from "node:assert/strict";
import { test } from "node:test";
import { RunFailedError, runBrainstorm } from "../src/harness/runner.ts";
import { embeddingText } from "../src/layers/repulsion.ts";
import type { ChatPrompt, LlmClient } from "../src/harness/types.ts";
import { mockDeps } from "./helpers.ts";

test("different run_ids give different facets, seeds and final ideas", async () => {
  const deps = mockDeps();
  const runs = [];
  for (let i = 0; i < 5; i++) runs.push(await runBrainstorm({ runId: `distinct-${i}` }, deps));

  const facetKeys = runs.map((r) => [r.record.facets.target, r.record.facets.intervention, r.record.facets.constraint, r.record.facets.operator].join("|"));
  assert.equal(new Set(facetKeys).size, runs.length, "facet combinations repeated");
  const seedKeys = runs.map((r) => r.record.seeds.map((s) => s.text).sort().join("|"));
  assert.equal(new Set(seedKeys).size, runs.length, "seed sets repeated");
  const titles = runs.flatMap((r) => r.selected.map((i) => i.idea.title));
  assert.equal(new Set(titles).size, titles.length, "selected ideas repeated across runs");

  for (const r of runs) {
    assert.ok(r.selected.length >= 1);
    assert.ok(r.selected.filter((i) => i.is_wildcard).length <= 1);
    assert.ok(r.selected.every((i) => i.status === "pending" && i.reject_reason === null));
  }
  assert.equal(deps.store.loadRuns().length, 5);
});

test("the same run_id reproduces seed and facet draws given the same history", async () => {
  const first = await runBrainstorm({ runId: "replay" }, mockDeps());
  const fresh = await runBrainstorm({ runId: "replay" }, mockDeps());
  assert.deepEqual(fresh.record.seeds, first.record.seeds);
  assert.deepEqual(fresh.record.facets, first.record.facets);
  assert.deepEqual(fresh.record.ideas.map((i) => i.idea), first.record.ideas.map((i) => i.idea));
});

test("re-running a run_id on the same history repels every idea seen before", async () => {
  const deps = mockDeps();
  const first = await runBrainstorm({ runId: "again" }, deps);
  const second = await runBrainstorm({ runId: "again" }, deps);
  // シードは履歴に依存しない。軸はバンディット統計が更新されるので変わりうる。
  assert.deepEqual(second.record.seeds, first.record.seeds);
  const seen = new Set(first.record.ideas.map((i) => i.idea.title));
  const repeats = second.record.ideas.filter((i) => seen.has(i.idea.title));
  assert.ok(repeats.every((i) => i.reject_reason === "similarity"));
  assert.ok(!second.selected.some((i) => seen.has(i.idea.title)));
});

test("on an empty history no idea looks more novel for being generated first", async () => {
  const res = await runBrainstorm({ runId: "order" }, mockDeps());
  assert.ok(res.record.ideas.length > 1);
  assert.ok(res.record.ideas.every((i) => i.max_similarity === 0));
});

test("ideas that break the constraint axis are rejected before scoring and say why", async () => {
  const deps = mockDeps();
  const res = await runBrainstorm({ runId: "constraint" }, deps);
  const broken = res.record.ideas.filter((i) => i.reject_reason === "constraint");
  assert.ok(broken.length > 0);
  assert.ok(broken.every((i) => / 5$/.test(i.idea.title) && i.scores === null && i.constraint_violation?.startsWith("mock:")));
  assert.ok(!res.selected.some((i) => i.reject_reason === "constraint" || / 5$/.test(i.idea.title)));
  assert.equal(deps.llm.calls.filter((c) => c.step === "constraint").length, 1);

  const off = mockDeps();
  off.config.harness.selection.check_constraint = false;
  const unchecked = await runBrainstorm({ runId: "constraint" }, off);
  assert.equal(off.llm.calls.filter((c) => c.step === "constraint").length, 0);
  assert.ok(!unchecked.record.ideas.some((i) => i.reject_reason === "constraint"));
});

test("ideas dropped for the constraint count as missing candidates, so the critic re-diverges", async () => {
  const deps = mockDeps();
  deps.config.harness.min_candidates = 15; // 5 件目が落ちれば足りなくなる
  deps.config.harness.critic_rounds = 1;
  const res = await runBrainstorm({ runId: "constraint-critic" }, deps);
  assert.deepEqual(deps.llm.calls.map((c) => c.step), ["generate", "constraint", "critic", "constraint", "evaluate"]);
  assert.ok(res.record.ideas.some((i) => i.reject_reason === "constraint" && i.idea.title.startsWith("Alt ")));
});

test("a failed constraint check is recorded and the run goes on without it", async () => {
  const deps = mockDeps();
  const llm = deps.llm;
  const failing: LlmClient = {
    complete: (model: string, prompt: ChatPrompt, options) =>
      prompt.user.includes("<!-- step: constraint -->") ? Promise.reject(new Error("boom")) : llm.complete(model, prompt, options),
  };
  const res = await runBrainstorm({ runId: "constraint-fail" }, { ...deps, llm: failing });
  assert.ok(res.selected.length > 0);
  assert.ok(!res.record.ideas.some((i) => i.reject_reason === "constraint"));
  assert.ok(res.record.errors.some((e) => /boom/.test(e.message)));
});

test("an idea injected into history is rejected by the similarity gate", async () => {
  const probe = await runBrainstorm({ runId: "inject" }, mockDeps());
  const target = probe.selected[0]!;

  const deps = mockDeps();
  const [vector] = await deps.embedder.embed([embeddingText(target.idea)]);
  deps.store.appendVectors([{ idea_id: "injected:0", embedder: deps.embedder.id, vector: vector! }]);

  const res = await runBrainstorm({ runId: "inject" }, deps);
  const same = res.record.ideas.find((i) => i.idea.title === target.idea.title)!;
  assert.equal(same.status, "rejected");
  assert.equal(same.reject_reason, "similarity");
  assert.ok(same.max_similarity > 0.99);
  assert.ok(!res.selected.some((i) => i.idea.title === target.idea.title));
});

test("ideas missing who/cost/how are rejected as not viable", async () => {
  const deps = mockDeps();
  deps.config.harness.similarity_threshold = 1.01; // ゲートを素通しにして viability だけを見る
  const res = await runBrainstorm({ runId: "viability" }, deps);
  const notViable = res.record.ideas.filter((i) => i.reject_reason === "viability");
  assert.ok(notViable.length > 0);
  assert.ok(notViable.every((i) => i.idea.who === "" && i.scores === null));
});

test("critic diverges again when too few candidates pass", async () => {
  const deps = mockDeps();
  deps.config.harness.min_candidates = 1000;
  deps.config.harness.critic_rounds = 2;
  await runBrainstorm({ runId: "critic" }, deps);
  assert.equal(deps.llm.calls.filter((c) => c.step === "critic").length, 2);
});

test("one failing generator model is recorded and the run continues", async () => {
  const deps = mockDeps();
  deps.config.harness.generator_models = ["a/model", "b/model"];
  const failing = "a/model";
  const inner = deps.llm;
  const llm: LlmClient = {
    complete: (model: string, p: ChatPrompt, o) => (model === failing && p.user.includes("step: generate") ? Promise.reject(new Error("boom")) : inner.complete(model, p, o)),
  };
  const res = await runBrainstorm({ runId: "partial" }, { ...deps, llm });
  assert.ok(res.record.errors.some((e) => e.model === failing && e.stage === "generate"));
  assert.ok(res.selected.length > 0);
});

test("a run where every generator fails is logged and raises RunFailedError", async () => {
  const deps = mockDeps();
  const llm: LlmClient = { complete: () => Promise.reject(new Error("down")) };
  await assert.rejects(runBrainstorm({ runId: "dead" }, { ...deps, llm }), RunFailedError);
  const [logged] = deps.store.loadRuns();
  assert.equal(logged!.ideas.length, 0);
  assert.equal(logged!.errors.length, deps.config.harness.generator_models.length);
});

test("review accept rewards the run's facets once and updates status", async () => {
  const deps = mockDeps();
  const res = await runBrainstorm({ runId: "review" }, deps);
  const id = res.selected[0]!.idea_id;
  const key = `operator::${res.record.facets.operator}`;
  const before = deps.store.loadStats()[key]!.reward;

  deps.store.review(id, "accepted");
  deps.store.review(id, "accepted");
  assert.ok(Math.abs(deps.store.loadStats()[key]!.reward - (before + 1)) < 1e-9);
  assert.equal(deps.store.findIdea(id)!.idea.status, "accepted");

  deps.store.review(id, "rejected");
  assert.equal(deps.store.findIdea(id)!.idea.status, "rejected");
  assert.throws(() => deps.store.review("nope:0", "accepted"), /unknown idea_id/);
});

test("saturated clusters from history feed the anti-pattern list", async () => {
  const deps = mockDeps();
  deps.config.harness.clusters = { threshold: 0.3, min_size: 2, top_m: 2 };
  await runBrainstorm({ runId: "sat-1" }, deps);
  const res = await runBrainstorm({ runId: "sat-2" }, deps);
  const stat = deps.config.harness.static_anti_patterns;
  assert.ok(res.record.facets.anti_patterns.length > stat.length, "no cluster labels were added");
});

test("cost: generator outputs are embedded in one call, and scoring is skipped when every candidate is selected anyway", async () => {
  const deps = mockDeps();
  const h = deps.config.harness;
  h.critic_rounds = 0;
  h.selection.top_k = 100; // 候補は必ず top_k 以下 → 採点しても選出は変わらない
  const embedCalls: number[] = [];
  const embedder = { id: deps.embedder.id, embed: (texts: string[]) => (embedCalls.push(texts.length), deps.embedder.embed(texts)) };

  const res = await runBrainstorm({ runId: "cheap" }, { ...deps, embedder });
  assert.equal(embedCalls.length, 1, "one embedding request for all generator models");
  assert.equal(embedCalls[0], res.record.ideas.length);
  assert.equal(deps.llm.calls.filter((c) => c.step === "evaluate").length, 0, "no scoring call");
  const selected = res.record.ideas.filter((i) => i.reject_reason === null);
  assert.ok(selected.length > 0 && selected.every((i) => i.scores === null), "skipped runs carry no estimated scores");
  assert.ok(res.record.ideas.filter((i) => i.reject_reason === "not_selected").length === 0);

  h.selection.skip_scoring_when_all_selected = false;
  await runBrainstorm({ runId: "scored" }, deps);
  assert.equal(deps.llm.calls.filter((c) => c.step === "evaluate").length, 1, "the switch turns the skip off");
});
