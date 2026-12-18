import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { HashEmbedder } from "../src/adapters/embedder.ts";
import { MockLlm } from "../src/adapters/llm.ts";
import { loadConfig } from "../src/harness/config.ts";
import type { RunDeps } from "../src/harness/runner.ts";
import type { Config } from "../src/harness/types.ts";
import { HistoryStore } from "../src/storage/history.ts";

export const ROOT = resolve(import.meta.dirname, "..");

export function tempConfig(): Config {
  const config = loadConfig(ROOT);
  config.harness.data_dir = mkdtempSync(join(tmpdir(), "brainstorm-test-"));
  return config;
}

export function mockDeps(config = tempConfig()): RunDeps & { llm: MockLlm; store: HistoryStore } {
  return {
    config,
    llm: new MockLlm(),
    embedder: new HashEmbedder(config.harness.embedding.dims),
    store: new HistoryStore(config.harness.data_dir),
    retryDelayMs: 0,
  };
}
