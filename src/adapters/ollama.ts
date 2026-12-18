import type { ChatPrompt, Embedder, HarnessConfig, LlmClient, LlmOptions } from "../harness/types.ts";
import { l2normalize } from "./embedder.ts";

/** モデル ID の provider。`ollama/qwen3:8b` のように書いたモデルは pi を通さず ollama の HTTP API を直接呼ぶ。 */
export const OLLAMA_PROVIDER = "ollama";
const PREFIX = `${OLLAMA_PROVIDER}/`;

export type OllamaSettings = HarnessConfig["ollama"];

export function isOllamaModel(model: string): boolean {
  return model.startsWith(PREFIX);
}

/** `ollama/qwen3:8b` → `qwen3:8b`。 */
export function ollamaName(model: string): string {
  return isOllamaModel(model) ? model.slice(PREFIX.length) : model;
}

/** 接続先。環境変数 OLLAMA_BASE_URL が設定より優先する（コンテナからホストの ollama を指すときなど）。 */
export function ollamaBaseUrl(s: OllamaSettings, env: NodeJS.ProcessEnv = process.env): string {
  return (env.OLLAMA_BASE_URL || s.base_url).replace(/\/+$/, "");
}

/**
 * fetch の失敗を、RoutedLlm が分類できる文言にする。
 * 接続できない（ECONNREFUSED など）は transient、404（モデルが無い）は unavailable として冷却される。
 */
async function post(url: string, body: unknown, signal: AbortSignal, label: string): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal });
  } catch (e) {
    if (signal.aborted) throw e;
    const cause = (e as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`${label}: cannot reach ollama at ${new URL(url).origin} (${cause?.code ?? cause?.message ?? (e as Error).message}). Start it with \`ollama serve\``);
  }
  const text = await res.text();
  if (!res.ok) {
    const detail = (() => {
      try {
        return String((JSON.parse(text) as { error?: unknown }).error ?? text);
      } catch {
        return text;
      }
    })();
    const hint = res.status === 404 ? ` (model not found; run \`ollama pull ${(body as { model: string }).model}\`)` : "";
    throw new Error(`${label}: ollama HTTP ${res.status}: ${detail.slice(0, 300)}${hint}`);
  }
  return JSON.parse(text) as unknown;
}

/** 思考型モデル（qwen3 など）が本文に混ぜる <think>…</think> を除く。 */
export function withoutThinking(text: string): string {
  return text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}

/**
 * ollama の /api/chat を直接呼ぶ。pi の CLI と違い temperature と max_tokens（num_predict）を渡せる。
 * think は設定の値をそのまま送る（null なら送らずモデル既定）。思考を切ると qwen3 は数倍速い。
 */
export class OllamaLlm implements LlmClient {
  private readonly settings: OllamaSettings;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;

  constructor(settings: OllamaSettings, opts: { timeoutMs: number; baseUrl?: string }) {
    this.settings = settings;
    this.timeoutMs = opts.timeoutMs;
    this.baseUrl = opts.baseUrl ?? ollamaBaseUrl(settings);
  }

  async complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const name = ollamaName(model);
    const body = {
      model: name,
      stream: false,
      messages: [
        { role: "system", content: prompt.system },
        { role: "user", content: prompt.user },
      ],
      options: { temperature: options.temperature, num_predict: options.maxTokens, num_ctx: this.settings.num_ctx },
      keep_alive: this.settings.keep_alive,
      ...(this.settings.think !== null ? { think: options.think ?? this.settings.think } : {}),
    };
    let res: { message?: { content?: unknown } };
    try {
      res = (await post(`${this.baseUrl}/api/chat`, body, signal, model)) as typeof res;
    } catch (e) {
      // 時間切れは分類できる文言にして、RoutedLlm に別モデルへ切り替えさせる。
      if (timeout.aborted && !options.signal?.aborted) throw new Error(`${model} timed out after ${Math.round(this.timeoutMs / 1000)}s`);
      throw e;
    }
    const text = typeof res.message?.content === "string" ? withoutThinking(res.message.content) : "";
    if (!text) throw new Error(`${model}: empty response`);
    return text;
  }
}

/** ollama の /api/embed。日本語なら bge-m3 などの多言語モデルを pull して使う。 */
export class OllamaEmbedder implements Embedder {
  readonly id: string;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(model: string, baseUrl: string) {
    this.model = model;
    this.baseUrl = baseUrl;
    this.id = `ollama:${model}`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const body = (await post(`${this.baseUrl}/api/embed`, { model: this.model, input: texts }, AbortSignal.timeout(120_000), `embed ${this.model}`)) as {
      embeddings?: unknown;
    };
    if (!Array.isArray(body.embeddings) || body.embeddings.length !== texts.length) throw new Error(`embed ${this.model}: malformed response`);
    return (body.embeddings as number[][]).map(l2normalize);
  }
}

/**
 * 呼び出す前の確認: ollama に届くこと、使うモデルがすべて pull 済みであること。
 * 問題があれば利用者向けの説明を返す（問題なければ null）。
 */
export async function ollamaProblem(baseUrl: string, models: readonly string[], timeoutMs = 5000): Promise<string | null> {
  if (models.length === 0) return null;
  let tags: { models?: { name?: string; model?: string }[] };
  try {
    const res = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return `ollama at ${baseUrl} answered HTTP ${res.status}`;
    tags = (await res.json()) as typeof tags;
  } catch (e) {
    return `cannot reach ollama at ${baseUrl} (${(e as Error).message}). Start it with \`ollama serve\`, or set OLLAMA_BASE_URL`;
  }
  const have = new Set((tags.models ?? []).flatMap((m) => [m.name, m.model].filter((x): x is string => typeof x === "string")));
  // タグを省いた名前（qwen3）は ollama では :latest を指す。
  const missing = [...new Set(models)].filter((m) => !have.has(m) && !have.has(`${m}:latest`));
  return missing.length === 0 ? null : `ollama does not have ${missing.join(", ")}. Run: ${missing.map((m) => `ollama pull ${m}`).join(" && ")}`;
}

/** provider ごとに呼び先を切り替える。ollama/ のモデルは ollama へ、それ以外は fallback（pi）へ。 */
export class ProviderSwitchLlm implements LlmClient {
  private readonly ollama: LlmClient;
  private readonly fallback: LlmClient;

  constructor(ollama: LlmClient, fallback: LlmClient) {
    this.ollama = ollama;
    this.fallback = fallback;
  }

  complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    return (isOllamaModel(model) ? this.ollama : this.fallback).complete(model, prompt, options);
  }
}

/** 設定で使うモデル（生成・critic・採点・切替先）すべて。 */
export function configuredModels(h: HarnessConfig): string[] {
  return [...new Set([...h.generator_models, h.critic_model, h.scorer_model, ...h.routing.fallback_models])];
}
