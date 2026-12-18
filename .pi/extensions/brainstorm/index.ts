/**
 * pi 拡張: 4 層ブレインストーミング・パイプラインを pi 上で実行する。
 *
 *   /brainstorm [テーマ] [--run-id ID] [--mock] [--offline]
 *   /brainstorm-review <idea_id> accept|reject [理由]
 *   ツール brainstorm / search_ideas / get_idea / review_idea（エージェントから呼べる。定義は src/agent/tools.ts）
 *
 * LLM 呼び出しは ctx.modelRegistry.complete() を使うので、pi の認証・プロバイダ設定がそのまま効き、
 * temperature / maxTokens も harness.yaml の値で指定できる。
 */
import { fileURLToPath } from "node:url";
import { createEmbedder } from "../../../src/adapters/embedder.ts";
import { MockLlm } from "../../../src/adapters/llm.ts";
import { AGENT_TOOLS, runTool } from "../../../src/agent/tools.ts";
import { reviewIdea } from "../../../src/agent/usecases.ts";
import { loadConfig } from "../../../src/harness/config.ts";
import { formatRunSummary, type RunDeps, runBrainstorm } from "../../../src/harness/runner.ts";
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
type ToolResult = { content: { type: "text"; text: string }[]; details: unknown; structuredContent?: unknown; isError?: boolean };
type PiApi = {
  registerCommand(name: string, def: { description: string; handler: (args: string, ctx: Ctx) => Promise<void> }): void;
  registerTool(def: {
    name: string;
    label: string;
    description: string;
    promptGuidelines?: string[];
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
    executionMode?: "sequential" | "parallel";
    parameters: Record<string, unknown>;
    execute(id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: ((partial: ToolResult) => void) | undefined, ctx: Ctx): Promise<ToolResult>;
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

function storeFor(): { config: ReturnType<typeof loadConfig>; store: HistoryStore } {
  const config = loadConfig(ROOT);
  return { config, store: new HistoryStore(config.harness.data_dir) };
}

function runDepsFor(ctx: Ctx, opts: { mock: boolean; offline: boolean; signal?: AbortSignal; onProgress: (stage: string, msg: string) => void }): RunDeps {
  const { config, store } = storeFor();
  const embedder = createEmbedder(config.harness.embedding, async () => {
    const key = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
    if (!key) throw new Error("no OpenRouter credentials in pi");
    return key;
  });
  return {
    config,
    llm: opts.mock ? new MockLlm() : new PiRegistryLlm(ctx.modelRegistry),
    embedder,
    store,
    ...(opts.mock || opts.offline ? {} : { fetchFeed: httpFeedFetcher }),
    ...(opts.signal ? { signal: opts.signal } : {}),
    onProgress: opts.onProgress,
  };
}

function statusUpdater(ctx: Ctx): (stage: string, msg: string) => void {
  return (stage, msg) => {
    if (ctx.hasUI) ctx.ui.setStatus("brainstorm", `brainstorm: ${stage}${msg ? ` — ${msg.slice(0, 80)}` : ""}`);
  };
}

export default function brainstormExtension(pi: PiApi) {
  pi.registerCommand("brainstorm", {
    description: "Run the auto-brainstorming pipeline: /brainstorm [theme] [--run-id ID] [--mock] [--offline]",
    handler: async (args, ctx) => {
      try {
        const inv = parseCommandArgs(args);
        const deps = runDepsFor(ctx, { mock: inv.mock, offline: inv.offline, ...(ctx.signal ? { signal: ctx.signal } : {}), onProgress: statusUpdater(ctx) });
        const result = await runBrainstorm({ theme: inv.theme, ...(inv.runId ? { runId: inv.runId } : {}) }, deps);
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
    description: "Record a verdict for a brainstormed idea: /brainstorm-review <idea_id> accept|reject [reason]",
    handler: async (args, ctx) => {
      const [ideaId, verdict, ...reasonWords] = args.trim().split(/\s+/);
      const say = (m: string, level: "info" | "error") => (ctx.hasUI ? ctx.ui.notify(m, level) : process.stdout.write(`${m}\n`));
      if (!ideaId || (verdict !== "accept" && verdict !== "reject")) {
        say("usage: /brainstorm-review <idea_id> accept|reject [reason]", "error");
        return;
      }
      const reason = reasonWords.join(" ");
      try {
        const r = reviewIdea({ idea_id: ideaId, verdict, ...(reason ? { reason } : {}) }, storeFor().store);
        say(`${r.idea_id}: ${r.status} — ${r.title}`, "info");
      } catch (e) {
        say(e instanceof Error ? e.message : String(e), "error");
      }
    },
  });

  for (const tool of AGENT_TOOLS) {
    pi.registerTool({
      name: tool.name,
      label: tool.label,
      description: tool.description,
      promptGuidelines: tool.guidelines,
      annotations: tool.readOnly
        ? { readOnlyHint: true, openWorldHint: false }
        : { readOnlyHint: false, destructiveHint: false, openWorldHint: tool.name === "brainstorm" },
      ...(tool.readOnly ? {} : { executionMode: "sequential" as const }),
      parameters: tool.parameters,
      async execute(_id, params, signal, onUpdate, ctx) {
        const onProgress = (stage: string, msg: string) => {
          statusUpdater(ctx)(stage, msg);
          onUpdate?.({ content: [{ type: "text", text: `[${stage}] ${msg}`.slice(0, 200) }], details: { stage } });
        };
        try {
          const outcome = await runTool(tool, params, {
            store: storeFor().store,
            runDeps: () => runDepsFor(ctx, { mock: false, offline: false, ...(signal ? { signal } : {}), onProgress }),
          });
          return {
            content: [{ type: "text", text: JSON.stringify(outcome.result, null, 2) }],
            details: outcome.result,
            structuredContent: outcome.result,
            ...(outcome.ok ? {} : { isError: true }),
          };
        } finally {
          if (ctx.hasUI && tool.name === "brainstorm") ctx.ui.setStatus("brainstorm", undefined);
        }
      },
    });
  }
}
