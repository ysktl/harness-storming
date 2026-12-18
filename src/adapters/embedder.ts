import type { Embedder, EmbeddingProvider } from "../harness/types.ts";
import { OllamaEmbedder } from "./ollama.ts";

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function normalizeText(s: string): string {
  return s.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, " ").trim();
}

export function l2normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
  return n === 0 ? v : v.map((x) => x / n);
}

/**
 * 外部 API 不要の埋め込み。英単語の 1-gram と 2-gram を符号付きハッシュで dims 次元に落とす。
 * 意味的類似は捉えないが、言い換えの少ない重複や表層的な近さは検出できる。
 * （文字 n-gram は英語では "the"・"ing" のような共通の綴りが支配し、無関係な文どうしでも似てしまう。）
 */
export class HashEmbedder implements Embedder {
  readonly id: string;
  private readonly dims: number;

  constructor(dims = 512) {
    this.dims = dims;
    this.id = `hash-words-${dims}`;
  }

  embedOne(text: string): number[] {
    const v = new Array<number>(this.dims).fill(0);
    const add = (feature: string) => {
      const h = fnv1a(feature);
      v[h % this.dims]! += h & 0x80000000 ? -1 : 1;
    };
    const words = normalizeText(text).split(" ").filter(Boolean);
    for (const w of words) add(`w:${w}`);
    for (let i = 0; i + 1 < words.length; i++) add(`b:${words[i]} ${words[i + 1]}`);
    return l2normalize(v);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => this.embedOne(t));
  }
}

/** OpenRouter の OpenAI 互換 /embeddings。 */
export class OpenRouterEmbedder implements Embedder {
  readonly id: string;
  private readonly model: string;
  private readonly apiKey: () => Promise<string>;
  private readonly baseUrl: string;

  constructor(model: string, apiKey: () => Promise<string>, baseUrl = "https://openrouter.ai/api/v1") {
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    this.id = `openrouter:${model}`;
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const res = await fetch(`${this.baseUrl}/embeddings`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${await this.apiKey()}` },
      body: JSON.stringify({ model: this.model, input: texts }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new Error(`embeddings HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { data?: { index: number; embedding: number[] }[] };
    if (!Array.isArray(body.data) || body.data.length !== texts.length) throw new Error("embeddings: malformed response");
    return [...body.data].sort((a, b) => a.index - b.index).map((d) => l2normalize(d.embedding));
  }
}

/** 設定から埋め込み器を作る。openrouter のキーと ollama の接続先は呼び出し側が渡す。 */
export function createEmbedder(
  cfg: { provider: EmbeddingProvider; model: string; dims: number },
  deps: { openRouterKey: () => Promise<string>; ollamaBaseUrl: string },
): Embedder {
  switch (cfg.provider) {
    case "hash":
      return new HashEmbedder(cfg.dims);
    case "openrouter":
      return new OpenRouterEmbedder(cfg.model, deps.openRouterKey);
    case "ollama":
      return new OllamaEmbedder(cfg.model, deps.ollamaBaseUrl);
  }
}
