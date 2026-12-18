/**
 * pi 拡張: 4 層ブレインストーミング・パイプラインを pi 上で実行する。
 *
 *   /brainstorm [テーマ] [--run-id ID] [--mock] [--offline]
 *   /brainstorm-review <idea_id> accept|reject
 *   ツール brainstorm（エージェントから呼べる）
 *
 * LLM 呼び出しは ctx.modelRegistry.complete() を使うので、pi の認証・プロバイダ設定がそのまま効き、
 * temperature / maxTokens も harness.yaml の値で指定できる。
 */
import { fileURLToPath } from "node:url";
import { createEmbedder } from "../../../src/adapters/embedder.ts";
import { MockLlm } from "../../../src/adapters/llm.ts";
import { loadConfig } from "../../../src/harness/config.ts";
import { formatRunSummary, type RunResult, runBrainstorm } from "../../../src/harness/runner.ts";
import type { ChatPrompt, LlmClient, LlmOptions } from "../../../src/harness/types.ts";
import { httpFeedFetcher } from "../../../src/layers/seed_sampler.ts";
import { HistoryStore } from "../../../src/storage/history.ts";

// pi の型パッケージに依存しないための最小構造型（必要な部分だけ）。
type PiModel = { provider: string; id: string };
type AssistantMessage = { content: { type: string; text?: string }[]; stopReason: string; errorMessage?: string };
type ModelRegistry = {
  find(provider: string, modelId: string): PiModel | undefined;
  complete(
    model: PiModel,
    context: { systemPrompt?: string; messages: { role: "user"; content: { type: "text"; text: string }[]; timestamp: number }[] },
    options?: { temperature?: number; maxTokens?: number; signal?: AbortSignal },
  ): Promise<AssistantMessage>;
  getApiKeyForProvider(provider: string): Promise<string | undefined>;
};
type Ctx = {
  hasUI: boolean;
  modelRegistry: ModelRegistry;
  signal?: AbortSignal;
  ui: { notify(message: string, level: "info" | "warning" | "error"): void; setStatus(key: string, text: string | undefined): void };
};
type ToolResult = { content: { type: "text"; text: string }[]; details: unknown };
type PiApi = {
  registerCommand(name: string, def: { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }): void;
  registerTool(def: {
    name: string;
    label: string;
    description: string;
    parameters: Record<string, unknown>;
    execute(id: string, params: { theme?: string; run_id?: string }, signal: AbortSignal | undefined, onUpdate: unknown, ctx: Ctx): Promise<ToolResult>;
  }): void;
  sendMessage(message: { customType: string; content: string; display: boolean; details?: unknown }): void;
};

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** harness.yaml のモデル ID（provider/model）を pi のモデルに解決して呼ぶ。 */
class PiRegistryLlm implements LlmClient {
  private readonly registry: ModelRegistry;
  constructor(registry: ModelRegistry) {
    this.registry = registry;
  }

  async complete(modelId: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    const slash = modelId.indexOf("/");
    const model = slash > 0 ? this.registry.find(modelId.slice(0, slash), modelId.slice(slash + 1)) : undefined;
    if (!model) throw new Error(`model not found in pi registry: ${modelId}`);
    const res = await this.registry.complete(
      model,
      { systemPrompt: prompt.system, messages: [{ role: "user", content: [{ type: "text", text: prompt.user }], timestamp: Date.now() }] },
      { temperature: options.temperature, maxTokens: options.maxTokens, ...(options.signal ? { signal: options.signal } : {}) },
    );
    if (res.stopReason === "error" || res.stopReason === "aborted") throw new Error(`${modelId}: ${res.errorMessage ?? res.stopReason}`);
    const text = res.content.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("\n").trim();
    if (!text) throw new Error(`${modelId}: empty response`);
    return text;
  }
}

type Invocation = { theme: string | null; runId?: string; mock: boolean; offline: boolean };

function parseCommandArgs(args: string): Invocation {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const inv: Invocation = { theme: null, mock: false, offline: false };
  const words: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--mock") inv.mock = true;
    else if (t === "--offline") inv.offline = true;
    else if (t === "--run-id" && tokens[i + 1]) inv.runId = tokens[++i]!;
    else words.push(t);
  }
  if (words.length > 0) inv.theme = words.join(" ");
  return inv;
}

async function execute(inv: Invocation, ctx: Ctx, signal?: AbortSignal): Promise<RunResult> {
  const config = loadConfig(ROOT);
  const store = new HistoryStore(config.harness.data_dir);
  const embedder = createEmbedder(config.harness.embedding, async () => {
    const key = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
    if (!key) throw new Error("no OpenRouter credentials in pi");
    return key;
  });
  return runBrainstorm(
    { theme: inv.theme, ...(inv.runId ? { runId: inv.runId } : {}) },
    {
      config,
      llm: inv.mock ? new MockLlm() : new PiRegistryLlm(ctx.modelRegistry),
      embedder,
      store,
      ...(inv.mock || inv.offline ? {} : { fetchFeed: httpFeedFetcher }),
      ...(signal ? { signal } : {}),
      onProgress: (stage, msg) => {
        if (ctx.hasUI) ctx.ui.setStatus("brainstorm", `brainstorm: ${stage}${msg ? ` — ${msg.slice(0, 80)}` : ""}`);
      },
    },
  );
}

export default function brainstormExtension(pi: PiApi) {
  pi.registerCommand("brainstorm", {
    description: "Run the auto-brainstorming pipeline: /brainstorm [theme] [--run-id ID] [--mock] [--offline]",
    handler: async (args, ctx) => {
      try {
        const result = await execute(parseCommandArgs(args), ctx, ctx.signal);
        const summary = formatRunSummary(result);
        if (ctx.hasUI) pi.sendMessage({ customType: "brainstorm", content: summary, display: true, details: result.record });
        else process.stdout.write(`${summary}\n`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (ctx.hasUI) ctx.ui.notify(`brainstorm failed: ${msg}`, "error");
        else process.stderr.write(`brainstorm failed: ${msg}\n`);
      } finally {
        if (ctx.hasUI) ctx.ui.setStatus("brainstorm", undefined);
      }
    },
  });

  pi.registerCommand("brainstorm-review", {
    description: "Record a verdict for a brainstormed idea: /brainstorm-review <idea_id> accept|reject",
    handler: async (args, ctx) => {
      const [ideaId, verdict] = args.trim().split(/\s+/);
      const say = (m: string, level: "info" | "error") => (ctx.hasUI ? ctx.ui.notify(m, level) : process.stdout.write(`${m}\n`));
      if (!ideaId || (verdict !== "accept" && verdict !== "reject")) {
        say("usage: /brainstorm-review <idea_id> accept|reject", "error");
        return;
      }
      try {
        const store = new HistoryStore(loadConfig(ROOT).harness.data_dir);
        const idea = store.review(ideaId, verdict === "accept" ? "accepted" : "rejected");
        say(`${idea.idea_id}: ${idea.status} — ${idea.idea.title}`, "info");
      } catch (e) {
        say(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  pi.registerTool({
    name: "brainstorm",
    label: "Brainstorm",
    description:
      "Generate novel ideas with the 4-layer auto-brainstorming pipeline (external seeds, orthogonal facets, repulsion against past ideas, scoring with a wildcard). Returns the selected ideas. Takes minutes.",
    parameters: {
      type: "object",
      properties: {
        theme: { type: "string", description: "Optional theme. Omit for a fully automatic run." },
        run_id: { type: "string", description: "Optional run id to reproduce seed and facet draws." },
      },
      additionalProperties: false,
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const result = await execute({ theme: params.theme ?? null, ...(params.run_id ? { runId: params.run_id } : {}), mock: false, offline: false }, ctx, signal);
      return { content: [{ type: "text", text: formatRunSummary(result) }], details: { run_id: result.record.run_id, selected: result.selected } };
    },
  });
}
