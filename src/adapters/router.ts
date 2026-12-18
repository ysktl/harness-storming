import type { ChatPrompt, FailureKind, HarnessConfig, LlmClient, LlmOptions } from "../harness/types.ts";
import { CallBudget, type Clock, RateLimitedLlm, rateLimiterFor, realClock } from "./ratelimit.ts";

const PATTERNS: [FailureKind, RegExp][] = [
  ["rate_limited", /\b429\b|rate.?limit|too many requests/i],
  ["exhausted", /\b402\b|insufficient|credit|quota/i],
  ["unavailable", /\b404\b|model not found|not found in pi registry|no endpoints/i],
  ["transient", /\b5\d\d\b|timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|socket hang up|overloaded|empty response/i],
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

export class AllModelsCoolingError extends Error {}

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

  constructor(inner: LlmClient, opts: { fallbacks: readonly string[]; cooldownMs: Record<FailureKind, number>; now?: () => number }) {
    this.inner = inner;
    this.fallbacks = opts.fallbacks;
    this.cooldownMs = opts.cooldownMs;
    this.now = opts.now ?? Date.now;
  }

  /** いま冷却中のモデルと、明けるまでのミリ秒。 */
  cooling(): Record<string, number> {
    const now = this.now();
    return Object.fromEntries([...this.coolUntil].filter(([, t]) => t > now).map(([m, t]) => [m, t - now]));
  }

  async complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    const chain = [...new Set([model, ...this.fallbacks])];
    let lastError: unknown = null;
    for (const m of chain) {
      if ((this.coolUntil.get(m) ?? 0) > this.now()) continue;
      try {
        const text = await this.inner.complete(m, prompt, options);
        if (m !== model) options.onEvent?.({ kind: "served", requested: model, model: m });
        return text;
      } catch (e) {
        const failure = options.signal?.aborted ? null : classifyFailure(e);
        if (failure === null) throw e;
        const cooldownMs = retryAfterMs(e) ?? this.cooldownMs[failure];
        this.coolUntil.set(m, this.now() + cooldownMs);
        options.onEvent?.({ kind: "failed", model: m, failure, cooldownMs, message: e instanceof Error ? e.message : String(e) });
        lastError = e;
      }
    }
    const wait = Math.min(...chain.map((m) => (this.coolUntil.get(m) ?? 0) - this.now()));
    const cause = lastError instanceof Error ? `; last error: ${lastError.message}` : "";
    throw new AllModelsCoolingError(`all models cooling down (next in ${Math.max(0, Math.ceil(wait / 1000))}s): ${chain.join(", ")}${cause}`);
  }
}

export type LlmStack = { llm: RoutedLlm; budget: CallBudget };

/**
 * 実モデル用のクライアントを組む: RoutedLlm → RateLimitedLlm → inner。
 * rateLimit=false（モック）なら流量制限を挟まず、予算だけ数える。
 */
export function buildLlmStack(inner: LlmClient, h: HarnessConfig, opts: { rateLimit: boolean; maxCalls?: number | null; clock?: Clock }): LlmStack {
  const clock = opts.clock ?? realClock;
  const budget = new CallBudget(opts.maxCalls ?? null);
  const limited = new RateLimitedLlm(inner, opts.rateLimit ? rateLimiterFor(h, clock) : null, budget);
  return { llm: new RoutedLlm(limited, { fallbacks: h.routing.fallback_models, cooldownMs: h.routing.cooldown_ms, now: clock.now }), budget };
}
