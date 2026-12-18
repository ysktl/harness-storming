#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createEmbedder } from "./adapters/embedder.ts";
import { MockLlm, PiCliLlm } from "./adapters/llm.ts";
import { loadConfig } from "./harness/config.ts";
import { AgentError, type AgentErrorResult, type AgentIdeaDetail, type AgentRunResult, type AgentSearchResult, toErrorResult } from "./agent/contract.ts";
import { brainstorm, getIdea, reviewIdea, searchIdeas } from "./agent/usecases.ts";
import { refreshClusters, type RunDeps } from "./harness/runner.ts";
import type { Seed } from "./harness/types.ts";
import { httpFeedFetcher } from "./layers/seed_sampler.ts";
import { HistoryStore } from "./storage/history.ts";

const USAGE = `Usage:
  node src/cli.ts run [--theme T] [--constraint C]... [--audience A] [--run-id ID] [--mock] [--offline] [--replay-seeds RUN_ID] [--json]
  node src/cli.ts search [--query Q] [--theme T] [--tag TAG] [--status S]... [--min-score X] [--run-id ID] [--limit N] [--cursor C] [--json]
  node src/cli.ts show <idea_id> [--json]
  node src/cli.ts review <idea_id> accept|reject [--reason TEXT] [--json]
  node src/cli.ts history [--limit N]
  node src/cli.ts clusters [--refresh]

Examples:
  node src/cli.ts run --theme "local transport" --constraint "no smartphone required" --audience "elderly people"
  node src/cli.ts run --run-id my-run-01        # an existing run_id returns the stored result (no model calls)
  node src/cli.ts search --query "当番" --status pending --status accepted --json
  node src/cli.ts show my-run-01:3 --json
  node src/cli.ts review my-run-01:3 accept --reason "cheap to pilot"

Common options:
  --json       print only JSON to stdout (schemas brainstorm.{run,search,idea,review,error}.v1); progress goes to stderr
  --root DIR   project root containing config/ (default: repository root)
  --data DIR   override data_dir

Exit codes:
  0 success   1 run failed or aborted   2 invalid input or unsupported option   3 not found or run_id conflict
  With --json, failures print {"schema":"brainstorm.error.v1","error":{"code",...}} to stdout.`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    theme: { type: "string" },
    "run-id": { type: "string" },
    "replay-seeds": { type: "string" },
    constraint: { type: "string", multiple: true },
    audience: { type: "string" },
    query: { type: "string" },
    tag: { type: "string" },
    status: { type: "string", multiple: true },
    "min-score": { type: "string" },
    cursor: { type: "string" },
    reason: { type: "string" },
    mock: { type: "boolean", default: false },
    offline: { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    limit: { type: "string" },
    refresh: { type: "boolean", default: false },
    root: { type: "string" },
    data: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

// `| head` などで出力先が閉じられても正常終了する。
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

const root = resolve(values.root ?? resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const config = loadConfig(root);
if (values.data) config.harness.data_dir = resolve(values.data);
const store = new HistoryStore(config.harness.data_dir);
const embedder = createEmbedder(config.harness.embedding, async () =>
  execFileSync(process.env.PI_BIN ?? "pi", ["auth", "print-api-key", "--provider", "openrouter"], { encoding: "utf8" }).trim(),
);

const EXIT_CODES: Record<AgentErrorResult["error"]["code"], number> = {
  run_failed: 1,
  aborted: 1,
  invalid_input: 2,
  unsupported_option: 2,
  not_found: 3,
  run_id_conflict: 3,
};

function fail(e: AgentError): number {
  const result = toErrorResult(e);
  if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stderr.write(`error (${e.code}): ${e.message}\n`);
  return EXIT_CODES[e.code];
}

function emit<T>(result: T, human: (r: T) => string): number {
  process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : `${human(result)}\n`);
  return 0;
}

function num(flag: string, v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (v.trim() === "" || !Number.isFinite(n)) throw new AgentError("invalid_input", `--${flag} must be a number`, { field: flag });
  return n;
}

function scoreLine(s: { total: number; novelty: number; feasibility: number; impact: number } | null, maxSim: number): string {
  return s
    ? `  est. total ${s.total.toFixed(2)}  novelty ${s.novelty.toFixed(2)}  feasibility ${s.feasibility.toFixed(2)}  impact ${s.impact.toFixed(2)}  maxSim ${maxSim.toFixed(2)}`
    : `  (not scored)  maxSim ${maxSim.toFixed(2)}`;
}

function formatRun(r: AgentRunResult): string {
  const lines = [
    `run_id: ${r.run_id}${r.reused ? "  (stored result; no new model calls)" : ""}`,
    ...(r.request.constraints.length > 0 ? [`constraints: ${r.request.constraints.join(" / ")}`] : []),
    ...(r.request.audience ? [`audience: ${r.request.audience}`] : []),
    `seeds: ${r.seeds.map((s) => `[${s.source}] ${s.text}`).join(" | ")}`,
    `facets: ${r.facets.target} / ${r.facets.intervention} / ${r.facets.constraint} / ${r.facets.operator}`,
    `ideas: ${r.counts.generated} generated, ${r.counts.repelled} repelled, ${r.counts.not_viable} not viable`,
    "",
  ];
  for (const i of r.selected) {
    const c = i.content;
    lines.push(
      `${i.evaluation.is_wildcard ? "[WILDCARD] " : ""}${c.title}  (${i.idea_id})`,
      `  ${c.summary}`,
      `  誰の: ${c.who} / どのコスト: ${c.cost} / どう: ${c.how}`,
      scoreLine(i.evaluation.estimated_scores, i.evaluation.max_similarity_to_history),
      "",
    );
  }
  if (r.warnings.length > 0) lines.push(`warnings: ${r.warnings.map((w) => `${w.stage}${w.model ? `[${w.model}]` : ""}: ${w.message}`).join("; ")}`);
  return lines.join("\n").trimEnd();
}

function formatSearch(r: AgentSearchResult): string {
  const lines = r.items.map(
    (i) => `${i.status.padEnd(8)} ${i.is_wildcard ? "W " : "  "}${(i.estimated_total ?? NaN).toFixed(2).padStart(4)}  ${i.idea_id}  ${i.title}`,
  );
  lines.push(`(${r.items.length} of ${r.total})${r.next_cursor ? `  next: --cursor ${r.next_cursor}` : ""}`);
  return lines.join("\n");
}

function formatDetail(d: AgentIdeaDetail): string {
  const { idea, provenance: p } = d;
  const c = idea.content;
  return [
    `${c.title}  (${idea.idea_id}, ${idea.status}${idea.evaluation.reject_reason ? `: ${idea.evaluation.reject_reason}` : ""})`,
    `  ${c.summary}`,
    `  仕組み: ${c.mechanism}`,
    `  誰の: ${c.who} / どのコスト: ${c.cost} / どう: ${c.how}`,
    `  tags: ${c.tags.join(", ")}`,
    scoreLine(idea.evaluation.estimated_scores, idea.evaluation.max_similarity_to_history),
    `run ${idea.run_id} at ${p.run_ts} by ${idea.evaluation.generated_by}; theme: ${p.theme ?? "(none)"}`,
    `  facets: ${p.facets.target} / ${p.facets.intervention} / ${p.facets.constraint} / ${p.facets.operator}`,
    `  seeds: ${p.seeds.map((s) => `[${s.source}] ${s.text}`).join(" | ")}`,
    ...d.reviews.map((r) => `review ${r.ts}: ${r.status}${r.reason ? ` — ${r.reason}` : ""}`),
  ].join("\n");
}

async function run(): Promise<number> {
  const deps: RunDeps = {
    config,
    llm: values.mock ? new MockLlm() : new PiCliLlm({ timeoutMs: config.harness.llm_timeout_ms }),
    embedder,
    store,
    ...(values.mock ? {} : { fetchFeed: httpFeedFetcher }),
    onProgress: (stage, msg) => process.stderr.write(`[${stage}] ${msg}\n`),
  };
  const params = {
    ...(values.theme !== undefined ? { theme: values.theme } : {}),
    ...(values.constraint ? { constraints: values.constraint } : {}),
    ...(values.audience !== undefined ? { audience: values.audience } : {}),
    ...(values["run-id"] !== undefined ? { run_id: values["run-id"] } : {}),
    ...(values.offline ? { offline: true } : {}),
  };
  let replaySeeds: Seed[] | undefined;
  if (values["replay-seeds"] !== undefined) {
    replaySeeds = store.loadRuns().find((r) => r.run_id === values["replay-seeds"])?.seeds;
    if (!replaySeeds) throw new AgentError("not_found", `run not found: ${values["replay-seeds"]}`, { field: "replay-seeds" });
  }
  return emit(await brainstorm(params, deps, replaySeeds ? { replaySeeds } : {}), formatRun);
}

function search(): number {
  const params = {
    ...(values.query !== undefined ? { query: values.query } : {}),
    ...(values.theme !== undefined ? { theme: values.theme } : {}),
    ...(values.tag !== undefined ? { tag: values.tag } : {}),
    ...(values.status ? { status: values.status } : {}),
    ...(values["min-score"] !== undefined ? { min_score: num("min-score", values["min-score"]) } : {}),
    ...(values["run-id"] !== undefined ? { run_id: values["run-id"] } : {}),
    ...(values.limit !== undefined ? { limit: num("limit", values.limit) } : {}),
    ...(values.cursor !== undefined ? { cursor: values.cursor } : {}),
  };
  return emit(searchIdeas(params, store), formatSearch);
}

function show(): number {
  return emit(getIdea({ idea_id: positionals[1] }, store), formatDetail);
}

function review(): number {
  const [ideaId, verdict] = positionals.slice(1);
  const r = reviewIdea({ idea_id: ideaId, verdict, ...(values.reason !== undefined ? { reason: values.reason } : {}) }, store);
  return emit(r, (x) => `${x.idea_id}: ${x.status} — ${x.title}`);
}

function history(): number {
  const runs = store.loadRuns().slice(-(num("limit", values.limit) ?? 10));
  for (const r of runs) {
    process.stdout.write(`${r.ts}  ${r.run_id}  ${r.facets.operator} × ${r.facets.constraint}\n`);
    for (const i of r.ideas.filter((x) => x.status !== "rejected" || x.reject_reason === null)) {
      process.stdout.write(`  ${i.status.padEnd(8)} ${i.is_wildcard ? "W " : "  "}${i.idea_id}  ${i.idea.title}\n`);
    }
  }
  return 0;
}

function clusters(): number {
  const cache = values.refresh ? refreshClusters(store, embedder, config) : (store.loadClusters(embedder.id) ?? refreshClusters(store, embedder, config));
  process.stdout.write(`embedder ${cache.embedder}, built ${cache.built_at}\n`);
  for (const c of cache.clusters) process.stdout.write(`  ${String(c.size).padStart(3)}  ${c.label}\n`);
  return 0;
}

async function main(): Promise<number> {
  const cmd = positionals[0];
  if (values.help || !cmd) {
    process.stdout.write(`${USAGE}\n`);
    return cmd ? 0 : 2;
  }
  switch (cmd) {
    case "run":
      return run();
    case "search":
      return search();
    case "show":
      return show();
    case "review":
      return review();
    case "history":
      return history();
    case "clusters":
      return clusters();
    default:
      process.stderr.write(`unknown command: ${cmd}\n${USAGE}\n`);
      return 2;
  }
}

try {
  process.exitCode = await main();
} catch (e) {
  if (!(e instanceof AgentError)) throw e;
  process.exitCode = fail(e);
}
