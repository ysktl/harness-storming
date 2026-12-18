#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createEmbedder } from "./adapters/embedder.ts";
import { MockLlm, PiCliLlm } from "./adapters/llm.ts";
import { loadConfig } from "./harness/config.ts";
import { formatRunSummary, refreshClusters, RunFailedError, runBrainstorm } from "./harness/runner.ts";
import type { Seed } from "./harness/types.ts";
import { httpFeedFetcher } from "./layers/seed_sampler.ts";
import { HistoryStore } from "./storage/history.ts";

const USAGE = `Usage:
  node src/cli.ts run [--theme T] [--run-id ID] [--mock] [--offline] [--replay-seeds RUN_ID] [--json]
  node src/cli.ts review <idea_id> accept|reject
  node src/cli.ts history [--limit N]
  node src/cli.ts clusters [--refresh]

Common options:
  --root DIR   project root containing config/ (default: repository root)
  --data DIR   override data_dir`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    theme: { type: "string" },
    "run-id": { type: "string" },
    mock: { type: "boolean", default: false },
    offline: { type: "boolean", default: false },
    "replay-seeds": { type: "string" },
    json: { type: "boolean", default: false },
    limit: { type: "string", default: "10" },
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

async function run(): Promise<number> {
  let replaySeeds: Seed[] | undefined;
  if (values["replay-seeds"]) {
    const src = store.loadRuns().find((r) => r.run_id === values["replay-seeds"]);
    if (!src) throw new Error(`run not found: ${values["replay-seeds"]}`);
    replaySeeds = src.seeds;
  }
  try {
    const result = await runBrainstorm(
      { ...(values["run-id"] ? { runId: values["run-id"] } : {}), theme: values.theme ?? null, ...(replaySeeds ? { replaySeeds } : {}) },
      {
        config,
        llm: values.mock ? new MockLlm() : new PiCliLlm({ timeoutMs: config.harness.llm_timeout_ms }),
        embedder,
        store,
        ...(values.offline || values.mock ? {} : { fetchFeed: httpFeedFetcher }),
        onProgress: (stage, msg) => process.stderr.write(`[${stage}] ${msg}\n`),
      },
    );
    process.stdout.write(values.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatRunSummary(result)}\n`);
    return 0;
  } catch (e) {
    if (e instanceof RunFailedError) {
      process.stderr.write(`${e.message}\n${e.record.errors.map((x) => `  ${x.model ?? ""} ${x.message}`).join("\n")}\n`);
      return 1;
    }
    throw e;
  }
}

function review(): number {
  const [ideaId, verdict] = positionals.slice(1);
  if (!ideaId || (verdict !== "accept" && verdict !== "reject")) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const idea = store.review(ideaId, verdict === "accept" ? "accepted" : "rejected");
  process.stdout.write(`${idea.idea_id}: ${idea.status} — ${idea.idea.title}\n`);
  return 0;
}

function history(): number {
  const runs = store.loadRuns().slice(-Number(values.limit));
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

process.exitCode = await main();
