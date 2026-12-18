#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createEmbedder } from "./adapters/embedder.ts";
import { MockLlm, PiCliLlm } from "./adapters/llm.ts";
import { loadConfig } from "./harness/config.ts";
import { parse as parseYaml } from "yaml";
import { AgentError, type AgentErrorResult, toErrorResult } from "./agent/contract.ts";
import { brainstorm, getIdea, reviewIdea, searchIdeas } from "./agent/usecases.ts";
import { refreshClusters, type RunDeps } from "./harness/runner.ts";
import type { Seed } from "./harness/types.ts";
import { httpFeedFetcher } from "./layers/seed_sampler.ts";
import { HistoryStore } from "./storage/history.ts";
import { colorEnabled, type FormatOptions, formatDetail, formatReview, formatRun, formatSearch, makePaint, makeShortener } from "./ui/format.ts";
import { progressPrinter } from "./ui/progress.ts";
import { buildReport } from "./ui/report.ts";
import { formatTriageSummary, terminalDecider, triage } from "./ui/triage.ts";

const USAGE = `Usage:
  node src/cli.ts run [--brief FILE] [--theme T] [--constraint C]... [--audience A] [--run-id ID] [--mock] [--offline] [--replay-seeds RUN_ID] [--json]
  node src/cli.ts search [--query Q] [--theme T] [--tag TAG] [--status S]... [--min-score X] [--run-id ID] [--limit N] [--cursor C] [--json]
  node src/cli.ts show <idea_id> [--json]
  node src/cli.ts review <idea_id> accept|reject [--reason TEXT] [--json]
  node src/cli.ts triage [--run-id ID]
  node src/cli.ts report [--run-id ID] [--out FILE]
  node src/cli.ts history [--limit N]
  node src/cli.ts clusters [--refresh]

Examples:
  node src/cli.ts run --theme "local transport" --constraint "no smartphone required" --audience "elderly people"
  node src/cli.ts run --run-id my-run-01        # an existing run_id returns the stored result (no model calls)
  node src/cli.ts search --query "当番" --status pending --status accepted --json
  node src/cli.ts show my-run-01:3 --json
  node src/cli.ts review my-run-01:3 accept --reason "cheap to pilot"
  node src/cli.ts run --brief briefs/example.yaml   # theme/constraints/audience from YAML; flags override, --constraint adds
  node src/cli.ts triage --run-id latest            # accept/reject pending ideas one key at a time
  node src/cli.ts report                            # write a self-contained HTML file of the history

Idea ids:
  Full ids ("<run_id>:3"), a unique run_id prefix ("9de84901:3") and the newest run ("latest:3") are accepted.
  --run-id in search/triage/report also accepts a prefix or "latest".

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
    brief: { type: "string" },
    out: { type: "string" },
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

function fmt(stream: { isTTY?: boolean } = process.stdout): FormatOptions {
  return { paint: makePaint(colorEnabled(stream)), short: makeShortener(store.loadRuns().map((r) => r.run_id)), surface: "cli" };
}

/** --brief の YAML を読む。中身の検証は brainstorm と同じユースケース層に任せる。 */
function readBrief(path: string): Record<string, unknown> {
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (e) {
    throw new AgentError("invalid_input", `cannot read brief ${path}: ${e instanceof Error ? e.message : String(e)}`, { field: "brief" });
  }
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new AgentError("invalid_input", `brief ${path} must be a YAML mapping`, { field: "brief" });
  const brief = raw as Record<string, unknown>;
  // --constraint はブリーフの制約に追加するので、ここで配列であることだけ確かめる（要素の検証はユースケース層）。
  if (brief.constraints !== undefined && !Array.isArray(brief.constraints)) throw new AgentError("invalid_input", `brief ${path}: constraints must be a list`, { field: "constraints" });
  return brief;
}

async function run(): Promise<number> {
  const deps: RunDeps = {
    config,
    llm: values.mock ? new MockLlm() : new PiCliLlm({ timeoutMs: config.harness.llm_timeout_ms }),
    embedder,
    store,
    ...(values.mock ? {} : { fetchFeed: httpFeedFetcher }),
    onProgress: progressPrinter((l) => process.stderr.write(l), Boolean(process.stderr.isTTY)),
  };
  const brief = values.brief !== undefined ? readBrief(values.brief) : {};
  const params = {
    ...brief,
    ...(values.theme !== undefined ? { theme: values.theme } : {}),
    ...(values.constraint ? { constraints: [...((brief.constraints as unknown[] | undefined) ?? []), ...values.constraint] } : {}),
    ...(values.audience !== undefined ? { audience: values.audience } : {}),
    ...(values["run-id"] !== undefined ? { run_id: values["run-id"] } : {}),
    ...(values.offline ? { offline: true } : {}),
  };
  let replaySeeds: Seed[] | undefined;
  if (values["replay-seeds"] !== undefined) {
    replaySeeds = store.loadRuns().find((r) => r.run_id === values["replay-seeds"])?.seeds;
    if (!replaySeeds) throw new AgentError("not_found", `run not found: ${values["replay-seeds"]}`, { field: "replay-seeds" });
  }
  const result = await brainstorm(params, deps, replaySeeds ? { replaySeeds } : {});
  return emit(result, (r) => formatRun(r, fmt()));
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
  return emit(searchIdeas(params, store), (r) => formatSearch(r, fmt()));
}

function show(): number {
  return emit(getIdea({ idea_id: positionals[1] }, store), (d) => formatDetail(d, fmt()));
}

function review(): number {
  const [ideaId, verdict] = positionals.slice(1);
  const r = reviewIdea({ idea_id: ideaId, verdict, ...(values.reason !== undefined ? { reason: values.reason } : {}) }, store);
  return emit(r, (x) => formatReview(x, fmt()));
}

function rejectJson(command: string): void {
  if (values.json) throw new AgentError("invalid_input", `${command} has no --json output; use search/show/review for JSON`, { field: "json" });
}

/** 1 行ずつ読む関数。TTY でなくても標準入力から読めるので、テストやスクリプトから流し込める。 */
function lineReader(): { read: (prompt: string) => Promise<string | null>; close: () => void } {
  const rl = createInterface({ input: process.stdin, terminal: false });
  const lines = rl[Symbol.asyncIterator]();
  return {
    read: async (prompt) => {
      process.stdout.write(prompt);
      const next = await lines.next();
      if (next.done) {
        process.stdout.write("\n");
        return null;
      }
      if (!process.stdin.isTTY) process.stdout.write(`${next.value}\n`);
      return next.value;
    },
    close: () => rl.close(),
  };
}

async function triageCommand(): Promise<number> {
  rejectJson("triage");
  const io = lineReader();
  try {
    const summary = await triage(store, values["run-id"] !== undefined ? { run: values["run-id"] } : {}, terminalDecider(io.read, (t) => process.stdout.write(`${t}\n`), fmt()));
    process.stdout.write(`\n${formatTriageSummary(summary)}\n`);
    return 0;
  } finally {
    io.close();
  }
}

function report(): number {
  rejectJson("report");
  const now = new Date();
  const { html, runs, ideas } = buildReport(store, { ...(values["run-id"] !== undefined ? { run: values["run-id"] } : {}), now });
  if (runs === 0 && values["run-id"] !== undefined) throw new AgentError("not_found", `run not found: ${values["run-id"]}`, { field: "run-id" });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const out = resolve(values.out ?? join(config.harness.data_dir, "reports", `brainstorm-${stamp}.html`));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  process.stdout.write(`${out}\n${runs} run・${ideas} 件を書き出しました。\n`);
  return 0;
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
    case "triage":
      return triageCommand();
    case "report":
      return report();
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
