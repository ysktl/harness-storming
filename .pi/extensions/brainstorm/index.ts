/**
 * pi 拡張: 4 層ブレインストーミング・パイプラインを pi 上で実行する。
 *
 *   /brainstorm [テーマ] [--run-id ID] [--mock] [--offline]
 *   /brainstorm-review <idea_id> accept|reject [理由]
 *   /brainstorm-triage [run]      未レビューの案を 1 件ずつ仕分ける
 *   /brainstorm-search <キーワード>
 *   /brainstorm-show <idea_id>
 *   （idea_id は短縮形 `9de84901:3` や `latest:3` も使える）
 *   ツール brainstorm / search_ideas / get_idea / review_idea（エージェントから呼べる。定義は src/agent/tools.ts）
 *
 * `ollama/` で始まるモデルはローカルの ollama を直接呼ぶ。それ以外は ctx.modelRegistry.complete() を使うので、pi の認証・プロバイダ設定がそのまま効き、
 * temperature / maxTokens も harness.yaml の値で指定できる。その外側にモデル自動切替とレート制限を重ねる。
 *
 * 権限（config/rbac.yaml）: ツールは principal `agent`、スラッシュコマンドは BRAINSTORM_PRINCIPAL か OS のユーザ名。
 */
import { fileURLToPath } from "node:url";
import { createEmbedder } from "../../../src/adapters/embedder.ts";
import { MockLlm } from "../../../src/adapters/llm.ts";
import { OllamaLlm, ollamaBaseUrl, ProviderSwitchLlm } from "../../../src/adapters/ollama.ts";
import { buildLlmStack, withLimits } from "../../../src/adapters/router.ts";
import { AGENT_PRINCIPAL, type Actor, actorFor, authorize, humanPrincipal } from "../../../src/agent/authz.ts";
import { AgentError } from "../../../src/agent/contract.ts";
import { AGENT_TOOLS, runTool } from "../../../src/agent/tools.ts";
import { brainstorm, getIdea, reviewIdea, searchIdeas } from "../../../src/agent/usecases.ts";
import { loadConfig } from "../../../src/harness/config.ts";
import type { RunDeps } from "../../../src/harness/runner.ts";
import type { ChatPrompt, LlmClient, LlmOptions } from "../../../src/harness/types.ts";
import { httpFeedFetcher } from "../../../src/layers/seed_sampler.ts";
import { HistoryStore } from "../../../src/storage/history.ts";
import { type FormatOptions, formatDetail, formatIdeaCard, formatReview, formatRun, formatSearch, makePaint, makeShortener } from "../../../src/ui/format.ts";
import { type Decide, formatTriageSummary, triage } from "../../../src/ui/triage.ts";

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
  ui: {
    notify(message: string, level: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
    select(title: string, options: string[]): Promise<string | undefined>;
    input(title: string, placeholder?: string): Promise<string | undefined>;
  };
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
  // 別の設定（CLI の --root に当たる）と保存先（--data に当たる）。テストや別の履歴で使う。
  const config = loadConfig(process.env.BRAINSTORM_ROOT ?? ROOT);
  if (process.env.BRAINSTORM_DATA_DIR) config.harness.data_dir = process.env.BRAINSTORM_DATA_DIR;
  return { config, store: new HistoryStore(config.harness.data_dir) };
}

/** スラッシュコマンド（人が打つ）の principal。 */
function humanActor(): Actor {
  return actorFor(storeFor().config.rbac, humanPrincipal());
}

/** 冷却状態とレート制限の枠を、拡張が生きている間は呼び出しをまたいで共有する。 */
const stacks = new WeakMap<ModelRegistry, ReturnType<typeof buildLlmStack>>();
function llmStackFor(registry: ModelRegistry, config: ReturnType<typeof loadConfig>, store: HistoryStore): ReturnType<typeof buildLlmStack> {
  let stack = stacks.get(registry);
  if (!stack) stacks.set(registry, (stack = buildLlmStack(new ProviderSwitchLlm(new OllamaLlm(config.harness.ollama, { timeoutMs: config.harness.llm_timeout_ms }), new PiRegistryLlm(registry)), config.harness, { rateLimit: true, persist: store.healthPersistence() })));
  return stack;
}

function runDepsFor(ctx: Ctx, opts: { mock: boolean; offline: boolean; signal?: AbortSignal; onProgress: (stage: string, msg: string) => void }): RunDeps {
  const { config, store } = storeFor();
  // --mock はモデルを呼ばないので、埋め込みも設定によらず hash にする。
  const embedder = createEmbedder(opts.mock ? { ...config.harness.embedding, provider: "hash" } : config.harness.embedding, {
    openRouterKey: async () => {
      const key = await ctx.modelRegistry.getApiKeyForProvider("openrouter");
      if (!key) throw new Error("no OpenRouter credentials in pi");
      return key;
    },
    ollamaBaseUrl: ollamaBaseUrl(config.harness.ollama),
  });
  const stack = opts.mock ? null : llmStackFor(ctx.modelRegistry, config, store);
  return {
    config,
    llm: stack ? stack.llm : new MockLlm(),
    embedder: withLimits(embedder, stack?.limiter ?? null),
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

function fmtFor(store: HistoryStore): FormatOptions {
  return { paint: makePaint(false), short: makeShortener(store.loadRuns().map((r) => r.run_id)), surface: "pi" };
}

function errorText(e: unknown): string {
  return e instanceof AgentError ? `${e.message}${e.code === "invalid_input" && e.details ? ` ${JSON.stringify(e.details)}` : ""}` : e instanceof Error ? e.message : String(e);
}

const TRIAGE_CHOICES = { accept: "accept", reject: "reject", skip: "skip (later)", quit: "quit" } as const;

/** pi のダイアログで仕分ける decide。選択を閉じたら終了として扱う。 */
function dialogDecider(ctx: Ctx, fmt: FormatOptions): Decide {
  return async (item, index, total) => {
    const card = [`[${index + 1}/${total}]`, ...formatIdeaCard(item.idea, "", fmt)].join("\n");
    const choice = await ctx.ui.select(card, Object.values(TRIAGE_CHOICES));
    if (choice === TRIAGE_CHOICES.accept || choice === TRIAGE_CHOICES.reject) {
      const reason = (await ctx.ui.input("Reason (optional)", "e.g. easy to pilot small"))?.trim();
      const action = choice === TRIAGE_CHOICES.accept ? "accept" : "reject";
      return reason ? { action, reason } : { action };
    }
    return choice === TRIAGE_CHOICES.skip ? { action: "skip" } : { action: "quit" };
  };
}

export default function brainstormExtension(pi: PiApi) {
  /** 結果を会話に出す。UI が無い（print モード）ときは標準出力へ。 */
  const show = (ctx: Ctx, text: string, details?: unknown) => {
    if (ctx.hasUI) pi.sendMessage({ customType: "brainstorm", content: text, display: true, ...(details !== undefined ? { details } : {}) });
    else process.stdout.write(`${text}\n`);
  };
  const fail = (ctx: Ctx, what: string, e: unknown) => {
    if (ctx.hasUI) ctx.ui.notify(`${what} failed: ${errorText(e)}`, "error");
    else process.stderr.write(`${what} failed: ${errorText(e)}\n`);
  };

  pi.registerCommand("brainstorm", {
    description: "Run the auto-brainstorming pipeline: /brainstorm [theme] [--run-id ID] [--mock] [--offline]",
    handler: async (args, ctx) => {
      try {
        const inv = parseCommandArgs(args);
        const deps = runDepsFor(ctx, { mock: inv.mock, offline: inv.offline, ...(ctx.signal ? { signal: ctx.signal } : {}), onProgress: statusUpdater(ctx) });
        const result = await brainstorm({ ...(inv.theme ? { theme: inv.theme } : {}), ...(inv.runId ? { run_id: inv.runId } : {}), offline: inv.offline }, deps, humanActor());
        show(ctx, formatRun(result, fmtFor(deps.store)), result);
      } catch (e) {
        fail(ctx, "brainstorm", e);
      } finally {
        if (ctx.hasUI) ctx.ui.setStatus("brainstorm", undefined);
      }
    },
  });

  pi.registerCommand("brainstorm-review", {
    description: "Record a verdict for a brainstormed idea: /brainstorm-review <idea_id> accept|reject [reason]",
    handler: async (args, ctx) => {
      const [ideaId, verdict, ...reasonWords] = args.trim().split(/\s+/);
      if (!ideaId || (verdict !== "accept" && verdict !== "reject")) {
        fail(ctx, "brainstorm-review", new Error("usage: /brainstorm-review <idea_id> accept|reject [reason]"));
        return;
      }
      const reason = reasonWords.join(" ");
      try {
        const store = storeFor().store;
        const r = reviewIdea({ idea_id: ideaId, verdict, ...(reason ? { reason } : {}) }, store, humanActor());
        if (ctx.hasUI) ctx.ui.notify(formatReview(r, fmtFor(store)), "info");
        else process.stdout.write(`${formatReview(r, fmtFor(store))}\n`);
      } catch (e) {
        fail(ctx, "brainstorm-review", e);
      }
    },
  });

  pi.registerCommand("brainstorm-triage", {
    description: "Accept or reject pending ideas one by one: /brainstorm-triage [run_id | prefix | latest]",
    handler: async (args, ctx) => {
      if (!ctx.hasUI) {
        fail(ctx, "brainstorm-triage", new Error("needs the interactive UI; use `node src/cli.ts triage` instead"));
        return;
      }
      try {
        const store = storeFor().store;
        const run = args.trim();
        const summary = await triage(store, run ? { run } : {}, dialogDecider(ctx, fmtFor(store)), humanActor());
        ctx.ui.notify(formatTriageSummary(summary), "info");
      } catch (e) {
        fail(ctx, "brainstorm-triage", e);
      }
    },
  });

  pi.registerCommand("brainstorm-search", {
    description: "Search past ideas: /brainstorm-search <keywords>",
    handler: async (args, ctx) => {
      try {
        authorize(humanActor(), "read");
        const store = storeFor().store;
        const query = args.trim();
        const result = searchIdeas({ ...(query ? { query } : {}), limit: 20 }, store);
        show(ctx, formatSearch(result, fmtFor(store)), result);
      } catch (e) {
        fail(ctx, "brainstorm-search", e);
      }
    },
  });

  pi.registerCommand("brainstorm-show", {
    description: "Show one idea with its provenance: /brainstorm-show <idea_id>",
    handler: async (args, ctx) => {
      try {
        authorize(humanActor(), "read");
        const store = storeFor().store;
        const detail = getIdea({ idea_id: args.trim() }, store);
        show(ctx, formatDetail(detail, fmtFor(store)), detail);
      } catch (e) {
        fail(ctx, "brainstorm-show", e);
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
          const { config, store } = storeFor();
          const outcome = await runTool(tool, params, {
            store,
            actor: actorFor(config.rbac, AGENT_PRINCIPAL),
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
