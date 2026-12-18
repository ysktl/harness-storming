#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createEmbedder } from "./adapters/embedder.ts";
import { locatePi, MockLlm, PiCliLlm } from "./adapters/llm.ts";
import { configuredModels, isOllamaModel, OllamaLlm, ollamaBaseUrl, ollamaName, ollamaProblem, ProviderSwitchLlm } from "./adapters/ollama.ts";
import { buildLlmStack, withLimits } from "./adapters/router.ts";
import { actorFor, authorize, humanPrincipal } from "./agent/authz.ts";
import { loadConfig } from "./harness/config.ts";
import { parse as parseYaml } from "yaml";
import { AgentError, type AgentErrorResult, toErrorResult } from "./agent/contract.ts";
import { brainstormLoop } from "./agent/loop.ts";
import { brainstorm, getIdea, reviewIdea, searchIdeas } from "./agent/usecases.ts";
import { refreshClusters, type RunDeps } from "./harness/runner.ts";
import type { Seed } from "./harness/types.ts";
import { httpFeedFetcher } from "./layers/seed_sampler.ts";
import { HistoryStore } from "./storage/history.ts";
import { colorEnabled, type FormatOptions, formatDetail, formatLoop, formatReview, formatRun, formatSearch, makePaint, makeShortener } from "./ui/format.ts";
import { progressPrinter, withHeartbeat } from "./ui/progress.ts";
import { buildReport } from "./ui/report.ts";
import { formatTriageSummary, terminalDecider, triage } from "./ui/triage.ts";

const USAGE = `Usage:
  node src/cli.ts run [--brief FILE] [--theme T] [--constraint C]... [--audience A] [--run-id ID] [--mock] [--offline] [--replay-seeds RUN_ID] [--json]
  node src/cli.ts loop [--runs N] [--duration 30m] [--concurrency C] [--max-calls N] [--brief FILE] [--theme T] [--constraint C]... [--audience A] [--mock] [--offline] [--json]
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
  node src/cli.ts search --query "roster" --status pending --status accepted --json
  node src/cli.ts show my-run-01:3 --json
  node src/cli.ts review my-run-01:3 accept --reason "cheap to pilot"
  node src/cli.ts run --brief briefs/example.yaml   # theme/constraints/audience from YAML; flags override, --constraint adds
  node src/cli.ts triage --run-id latest            # accept/reject pending ideas one key at a time
  node src/cli.ts report                            # write a self-contained HTML file of the history
  node src/cli.ts loop --runs 50 --concurrency 3    # many runs in parallel; Ctrl-C once stops starting new runs
  node src/cli.ts loop --duration 30m --max-calls 400

Idea ids:
  Full ids ("<run_id>:3"), a unique run_id prefix ("9de84901:3") and the newest run ("latest:3") are accepted.
  --run-id in search/triage/report also accepts a prefix or "latest".

Permissions (config/rbac.yaml):
  The principal is $BRAINSTORM_PRINCIPAL or the OS user name. read: search/show/history/clusters, report: report,
  review: review/triage, run: run, loop: loop.

Common options:
  --json       print only JSON to stdout (schemas brainstorm.{run,search,idea,review,error}.v1); progress goes to stderr
  --root DIR   project root containing config/ (default: repository root)
  --data DIR   override data_dir

Exit codes:
  0 success   1 run failed or aborted   2 invalid input or unsupported option   3 not found or run_id conflict
  4 forbidden by config/rbac.yaml or run quota exceeded
  5 environment: the data directory is not writable, or pi is missing (checked before any model call)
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
    runs: { type: "string" },
    duration: { type: "string" },
    concurrency: { type: "string" },
    "max-calls": { type: "string" },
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
const actor = actorFor(config.rbac, humanPrincipal());
// --mock はモデルを呼ばないので、埋め込みも設定によらず hash にする。
const embedder = createEmbedder(values.mock ? { ...config.harness.embedding, provider: "hash" } : config.harness.embedding, {
  openRouterKey: async () => execFileSync(process.env.PI_BIN ?? "pi", ["auth", "print-api-key", "--provider", "openrouter"], { encoding: "utf8" }).trim(),
  ollamaBaseUrl: ollamaBaseUrl(config.harness.ollama),
});

const EXIT_CODES: Record<AgentErrorResult["error"]["code"], number> = {
  run_failed: 1,
  aborted: 1,
  invalid_input: 2,
  unsupported_option: 2,
  not_found: 3,
  run_id_conflict: 3,
  forbidden: 4,
  quota_exceeded: 4,
  environment: 5,
};

/** 書き込みを伴うコマンドの事前確認: 保存先に書けること。 */
function checkWritable(): void {
  const path = store.unwritablePath();
  if (path) {
    const uid = typeof process.getuid === "function" ? process.getuid() : "?";
    throw new AgentError("environment", `cannot write ${path} as uid ${uid}. Make the data directory writable for this user. With rootless podman, add compose.podman.yaml: podman-compose -f compose.yaml -f compose.podman.yaml …`, {
      field: "data",
      details: { path, uid },
    });
  }
}

/**
 * 実モデルを呼ぶ前の確認。ollama/ のモデルは ollama に届いて pull 済みであること、それ以外のモデルがあれば pi があること。
 * モックなら保存先だけを確かめる。
 */
async function preflight(opts: { models: boolean }): Promise<void> {
  checkWritable();
  if (!opts.models) return;
  const models = configuredModels(config.harness);
  const ollamaModels = models.filter(isOllamaModel);
  const ollamaNames = [...ollamaModels.map(ollamaName), ...(config.harness.embedding.provider === "ollama" ? [config.harness.embedding.model] : [])];
  const base = ollamaBaseUrl(config.harness.ollama);
  const problem = await ollamaProblem(base, ollamaNames);
  if (problem) throw new AgentError("environment", problem, { field: "ollama", details: { base_url: base } });
  if (ollamaModels.length < models.length && !locatePi()) {
    throw new AgentError("environment", `pi was not found (PI_BIN=${process.env.PI_BIN ?? "pi"}). Install pi, or use --mock. In the container, the image was built without pi (INSTALL_PI=0); rebuild it: docker compose build brainstorm`, {
      field: "pi",
    });
  }
}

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

/** モデル呼び出しの層: RoutedLlm → RateLimitedLlm → ollama か pi（モックなら流量制限なし）。 */
function llmStack(maxCalls: number | null = null) {
  const timeoutMs = config.harness.llm_timeout_ms;
  const inner = values.mock ? new MockLlm() : new ProviderSwitchLlm(new OllamaLlm(config.harness.ollama, { timeoutMs }), new PiCliLlm({ timeoutMs }));
  // モックは冷却状態を保存しない（実モデルの記録を汚さない）。
  return buildLlmStack(inner, config.harness, { rateLimit: !values.mock, maxCalls, ...(values.mock ? {} : { persist: store.healthPersistence() }) });
}

/** --brief と --theme / --constraint / --audience / --offline を合わせた依頼。 */
function requestParams(): Record<string, unknown> {
  const brief = values.brief !== undefined ? readBrief(values.brief) : {};
  return {
    ...brief,
    ...(values.theme !== undefined ? { theme: values.theme } : {}),
    ...(values.constraint ? { constraints: [...((brief.constraints as unknown[] | undefined) ?? []), ...values.constraint] } : {}),
    ...(values.audience !== undefined ? { audience: values.audience } : {}),
    ...(values.offline ? { offline: true } : {}),
  };
}

async function run(): Promise<number> {
  await preflight({ models: !values.mock });
  const { llm, limiter } = llmStack();
  const beat = withHeartbeat(progressPrinter((l) => process.stderr.write(l), Boolean(process.stderr.isTTY)), 30_000);
  const deps: RunDeps = {
    config,
    llm,
    embedder: withLimits(embedder, limiter),
    store,
    ...(values.mock ? {} : { fetchFeed: httpFeedFetcher }),
    onProgress: beat.progress,
  };
  const params = { ...requestParams(), ...(values["run-id"] !== undefined ? { run_id: values["run-id"] } : {}) };
  let replaySeeds: Seed[] | undefined;
  if (values["replay-seeds"] !== undefined) {
    replaySeeds = store.loadRuns().find((r) => r.run_id === values["replay-seeds"])?.seeds;
    if (!replaySeeds) throw new AgentError("not_found", `run not found: ${values["replay-seeds"]}`, { field: "replay-seeds" });
  }
  const result = await brainstorm(params, deps, actor, replaySeeds ? { replaySeeds } : {}).finally(beat.stop);
  return emit(result, (r) => formatRun(r, fmt()));
}

/** `90s` `30m` `2h` `1500ms`、単位なしは秒。 */
function durationMs(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(v.trim());
  if (!m) throw new AgentError("invalid_input", "--duration must look like 90s, 30m or 2h", { field: "duration" });
  const unit = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[(m[2] ?? "s") as "ms" | "s" | "m" | "h"];
  return Math.round(Number(m[1]) * unit);
}

async function loop(): Promise<number> {
  if (values["run-id"] !== undefined) throw new AgentError("invalid_input", "loop names its runs <loop_id>-<n>; --run-id is not accepted", { field: "run-id" });
  authorize(actor, "loop");
  await preflight({ models: !values.mock });
  const maxCalls = num("max-calls", values["max-calls"]) ?? config.harness.loop.max_calls;
  const { llm, budget, limiter } = llmStack(maxCalls);
  // 1 回目の Ctrl-C は新しい run を始めない。2 回目は実行中の run も中断する。
  const stop = new AbortController();
  const abort = new AbortController();
  const onSigint = () => {
    if (!stop.signal.aborted) {
      stop.abort();
      process.stderr.write("\nstopping after the runs in progress (Ctrl-C again to abort them)\n");
    } else abort.abort();
  };
  process.on("SIGINT", onSigint);
  const deps: RunDeps = { config, llm, embedder: withLimits(embedder, limiter), store, signal: abort.signal, ...(values.mock ? {} : { fetchFeed: httpFeedFetcher }) };
  const params = {
    ...requestParams(),
    ...(values.runs !== undefined ? { runs: num("runs", values.runs) } : {}),
    ...(values.duration !== undefined ? { duration_ms: durationMs(values.duration) } : {}),
    ...(values.concurrency !== undefined ? { concurrency: num("concurrency", values.concurrency) } : {}),
  };
  try {
    const result = await brainstormLoop(params, deps, actor, {
      budget,
      stopSignal: stop.signal,
      onRunDone: (r) =>
        process.stderr.write(
          r.ok
            ? `[loop] ${r.run_id} ok: ${r.generated} ideas, ${r.selected} selected (calls ${budget.used}${budget.max !== null ? `/${budget.max}` : ""})\n`
            : `[loop] ${r.run_id} failed: ${(r.message ?? "").slice(0, 160)}\n`,
        ),
    });
    emit(result, (r) => formatLoop(r, fmt()));
    return result.runs.ok === 0 && result.runs.failed > 0 ? 1 : 0;
  } finally {
    process.off("SIGINT", onSigint);
  }
}

function search(): number {
  authorize(actor, "read");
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
  authorize(actor, "read");
  return emit(getIdea({ idea_id: positionals[1] }, store), (d) => formatDetail(d, fmt()));
}

function review(): number {
  checkWritable();
  const [ideaId, verdict] = positionals.slice(1);
  const r = reviewIdea({ idea_id: ideaId, verdict, ...(values.reason !== undefined ? { reason: values.reason } : {}) }, store, actor);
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
  checkWritable();
  const io = lineReader();
  try {
    const summary = await triage(store, values["run-id"] !== undefined ? { run: values["run-id"] } : {}, terminalDecider(io.read, (t) => process.stdout.write(`${t}\n`), fmt()), actor);
    process.stdout.write(`\n${formatTriageSummary(summary)}\n`);
    return 0;
  } finally {
    io.close();
  }
}

function report(): number {
  rejectJson("report");
  authorize(actor, "report");
  const now = new Date();
  const { html, runs, ideas } = buildReport(store, { ...(values["run-id"] !== undefined ? { run: values["run-id"] } : {}), now });
  if (runs === 0 && values["run-id"] !== undefined) throw new AgentError("not_found", `run not found: ${values["run-id"]}`, { field: "run-id" });
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 13);
  const out = resolve(values.out ?? join(config.harness.data_dir, "reports", `brainstorm-${stamp}.html`));
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, html);
  process.stdout.write(`${out}\nWrote ${runs} runs and ${ideas} ideas.\n`);
  return 0;
}

function history(): number {
  authorize(actor, "read");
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
  authorize(actor, "read");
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
    case "loop":
      return loop();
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
