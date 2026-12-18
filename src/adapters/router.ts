import type { ChatPrompt, Embedder, FailureKind, HarnessConfig, LlmClient, LlmOptions } from "../harness/types.ts";
import { CallBudget, type Clock, RateLimitedEmbedder, RateLimitedLlm, type RateLimiter, rateLimiterFor, realClock } from "./ratelimit.ts";

/** 冷却状態の保存先（HistoryStore の model_health.json）。プロセスをまたいで 402 のモデルを避ける。 */
export type HealthPersistence = {
  load(now: number): Record<string, number>;
  save(update: Record<string, number>, now: number): void;
};

const PATTERNS: [FailureKind, RegExp][] = [
  ["rate_limited", /\b429\b|rate.?limit|too many requests/i],
  ["exhausted", /\b402\b|insufficient|credit|quota/i],
  ["unavailable", /\b404\b|model not found|not found in pi registry|no endpoints/i],
  ["transient", /\b5\d\d\b|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|connection error|ENOTFOUND|EAI_AGAIN|overloaded|empty response|output token limit|truncated/i],
];

/** 失敗をエラーメッセージで分類する。どれにも当たらなければ null（切り替えずにそのまま投げる）。 */
export function classifyFailure(error: unknown): FailureKind | null {
  const message = error instanceof Error ? error.message : String(error);
  return PATTERNS.find(([, re]) => re.test(message))?.[0] ?? null;
}

function retryAfterMs(error: unknown): number | null {
  const m = /retry.?after\D{0,4}(\d+)/i.exec(error instanceof Error ? error.message : String(error));
  return m ? Number(m[1]) * 1000 : null;
}

/** どのモデルも冷却中。retryAfterMs は最初に明けるまでの時間で、withRetry はそれまで待ってから呼び直す。 */
export class AllModelsCoolingError extends Error {
  readonly retryAfterMs: number;
  constructor(message: string, retryAfterMs: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

const AUTH_FAILURE = /\b401\b|invalid api key|unauthori[sz]ed/i;

/** 認証の失敗。鍵はどのモデルも共通なので、別モデルへの切替も再試行もしない。 */
export class AuthFailedError extends Error {
  readonly retryable = false;
}

/**
 * 失敗したモデルを冷却し、要求モデル → fallback_models の順で冷却中でないモデルに切り替える。
 * 冷却状態はこのインスタンス（= プロセスや loop）の中で共有する。
 */
export class RoutedLlm implements LlmClient {
  private readonly inner: LlmClient;
  private readonly fallbacks: readonly string[];
  private readonly cooldownMs: Record<FailureKind, number>;
  private readonly now: () => number;
  private readonly coolUntil = new Map<string, number>();
  private readonly persist: HealthPersistence | null;

  constructor(
    inner: LlmClient,
    opts: { fallbacks: readonly string[]; cooldownMs: Record<FailureKind, number>; now?: () => number; persist?: HealthPersistence },
  ) {
    this.inner = inner;
    this.fallbacks = opts.fallbacks;
    this.cooldownMs = opts.cooldownMs;
    this.now = opts.now ?? Date.now;
    this.persist = opts.persist ?? null;
  }

  /** 他プロセスが記録した冷却を取り込む（遅い方を残す）。 */
  private sync(): void {
    if (!this.persist) return;
    for (const [m, t] of Object.entries(this.persist.load(this.now()))) if (t > (this.coolUntil.get(m) ?? 0)) this.coolUntil.set(m, t);
  }

  /** いま冷却中のモデルと、明けるまでのミリ秒。 */
  cooling(): Record<string, number> {
    const now = this.now();
    return Object.fromEntries([...this.coolUntil].filter(([, t]) => t > now).map(([m, t]) => [m, t - now]));
  }

  async complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    const chain = [...new Set([model, ...this.fallbacks])];
    this.sync();
    let lastError: unknown = null;
    for (const m of chain) {
      if ((this.coolUntil.get(m) ?? 0) > this.now()) continue;
      try {
        const text = await this.inner.complete(m, prompt, options);
        if (m !== model) options.onEvent?.({ kind: "served", requested: model, model: m });
        return text;
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        if (AUTH_FAILURE.test(message)) throw new AuthFailedError(`authentication failed for ${m}; check the API key (secrets/openrouter_api_key or pi auth): ${message}`);
        const failure = options.signal?.aborted ? null : classifyFailure(e);
        if (failure === null) throw e;
        const cooldownMs = retryAfterMs(e) ?? this.cooldownMs[failure];
        this.coolUntil.set(m, this.now() + cooldownMs);
        this.persist?.save({ [m]: this.now() + cooldownMs }, this.now());
        options.onEvent?.({ kind: "failed", model: m, failure, cooldownMs, message: e instanceof Error ? e.message : String(e) });
        lastError = e;
      }
    }
    const wait = Math.min(...chain.map((m) => (this.coolUntil.get(m) ?? 0) - this.now()));
    const cause = lastError instanceof Error ? `; last error: ${lastError.message}` : "";
    const waitMs = Math.max(0, wait);
    throw new AllModelsCoolingError(`all models cooling down (next in ${Math.ceil(waitMs / 1000)}s): ${chain.join(", ")}${cause}`, waitMs);
  }
}

export type LlmStack = {
  llm: RoutedLlm;
  budget: CallBudget;
  /** 外部 API の流量制限。埋め込みも同じ枠に入れる（withLimits）。モックでは null。 */
  limiter: RateLimiter | null;
};

/**
 * 実モデル用のクライアントを組む: RoutedLlm → RateLimitedLlm → inner。
 * rateLimit=false（モック）なら流量制限を挟まず、予算だけ数える。persist を渡すと冷却状態をプロセス間で共有する。
 */
export function buildLlmStack(
  inner: LlmClient,
  h: HarnessConfig,
  opts: { rateLimit: boolean; maxCalls?: number | null; clock?: Clock; persist?: HealthPersistence },
): LlmStack {
  const clock = opts.clock ?? realClock;
  const budget = new CallBudget(opts.maxCalls ?? null);
  const limiter = opts.rateLimit ? rateLimiterFor(h, clock) : null;
  const limited = new RateLimitedLlm(inner, limiter, budget);
  const llm = new RoutedLlm(limited, {
    fallbacks: h.routing.fallback_models,
    cooldownMs: h.routing.cooldown_ms,
    now: clock.now,
    ...(opts.persist ? { persist: opts.persist } : {}),
  });
  return { llm, budget, limiter };
}

/** 外部 API を呼ぶ埋め込み器を、モデル呼び出しと同じ provider の枠に入れる。ハッシュ埋め込みはそのまま。 */
export function withLimits(embedder: Embedder, limiter: RateLimiter | null): Embedder {
  return limiter && embedder.id.startsWith("openrouter:") ? new RateLimitedEmbedder(embedder, limiter, "openrouter") : embedder;
}
