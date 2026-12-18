/**
 * 量産時の性能計測（モック LLM・ハッシュ埋め込み、ネットワーク不要）。
 *   node scripts/bench.ts [runs=200] [concurrency=4]
 * 使い捨ての data に run を積み、run あたりの時間が履歴の増加でどう伸びるかと、モデル呼び出し数を出す。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HashEmbedder } from "../src/adapters/embedder.ts";
import { MockLlm } from "../src/adapters/llm.ts";
import { CallBudget, RateLimitedLlm } from "../src/adapters/ratelimit.ts";
import { brainstormLoop } from "../src/agent/loop.ts";
import { loadConfig } from "../src/harness/config.ts";
import { PERMISSIONS } from "../src/harness/types.ts";
import { HistoryStore } from "../src/storage/history.ts";

const runs = Number(process.argv[2] ?? 200);
const concurrency = Number(process.argv[3] ?? 4);
const config = loadConfig(resolve(import.meta.dirname, ".."));
config.harness.data_dir = mkdtempSync(join(tmpdir(), "bench-"));
const store = new HistoryStore(config.harness.data_dir);
const budget = new CallBudget(null);
const llm = new RateLimitedLlm(new MockLlm(), null, budget);
const actor = { id: "bench", role: "admin", permissions: new Set(PERMISSIONS), maxRunsPerHour: null };

const marks: number[] = [];
let last = performance.now();
const t0 = last;
const res = await brainstormLoop({ runs, concurrency }, { config, llm, embedder: new HashEmbedder(config.harness.embedding.dims), store, retryDelayMs: 0 }, actor, {
  budget,
  onRunDone: () => {
    const now = performance.now();
    marks.push(now - last);
    last = now;
  },
});
const total = performance.now() - t0;
const window = (from: number, to: number) => marks.slice(from, to).reduce((a, b) => a + b, 0) / Math.max(1, Math.min(to, marks.length) - from);
const q = Math.floor(marks.length / 4);
console.log(JSON.stringify({
  runs: res.runs.ok,
  total_ms: Math.round(total),
  ms_per_run_first_quarter: Math.round(window(0, q)),
  ms_per_run_last_quarter: Math.round(window(marks.length - q, marks.length)),
  ideas: res.ideas,
  calls: budget.used,
  calls_per_run: Math.round((budget.used / res.runs.ok) * 100) / 100,
  calls_per_selected: Math.round((budget.used / res.ideas.selected) * 100) / 100,
}, null, 1));
