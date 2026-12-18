import type { ChatPrompt, HarnessConfig, LlmClient, LlmOptions, RateLimitRule } from "../harness/types.ts";

/** 枠が空くまでの待ちが長すぎるときに投げる。RoutedLlm は rate_limited として別モデルへ切り替える。 */
export class RateLimitWaitError extends Error {
  readonly waitMs: number;
  constructor(key: string, waitMs: number) {
    super(`local rate limit for ${key}: next slot in ${Math.ceil(waitMs / 1000)}s (retry-after ${Math.ceil(waitMs / 1000)})`);
    this.waitMs = waitMs;
  }
}

export class BudgetExceededError extends Error {
  /** 待っても枠は戻らないので withRetry に再試行させない。 */
  readonly retryable = false;
}

/** 呼び出し総数の上限。null なら数えるだけ。 */
export class CallBudget {
  readonly max: number | null;
  used = 0;
  constructor(max: number | null) {
    this.max = max;
  }
  get exhausted(): boolean {
    return this.max !== null && this.used >= this.max;
  }
  take(): void {
    if (this.exhausted) throw new BudgetExceededError(`call budget exhausted (${this.max} calls)`);
    this.used++;
  }
}

export type Clock = { now: () => number; sleep: (ms: number, signal?: AbortSignal) => Promise<void> };

export const realClock: Clock = {
  now: Date.now,
  sleep: (ms, signal) =>
    new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
    }),
};

type Lane = { starts: number[]; active: number; waiters: (() => void)[] };

const WINDOW_MS = 60_000;

/** キー（provider）ごとのスライディングウィンドウ rpm と同時実行数。 */
export class RateLimiter {
  private readonly lanes = new Map<string, Lane>();
  private readonly rules: Record<string, RateLimitRule> & { default: RateLimitRule };
  private readonly maxWaitMs: number;
  private readonly clock: Clock;

  constructor(rules: Record<string, RateLimitRule> & { default: RateLimitRule }, maxWaitMs: number, clock: Clock = realClock) {
    this.rules = rules;
    this.maxWaitMs = maxWaitMs;
    this.clock = clock;
  }

  /** 枠を確保し、解放関数を返す。 */
  async acquire(key: string, signal?: AbortSignal): Promise<() => void> {
    const rule = this.rules[key] ?? this.rules.default;
    let lane = this.lanes.get(key);
    if (!lane) this.lanes.set(key, (lane = { starts: [], active: 0, waiters: [] }));
    const l = lane;
    const release = () => {
      l.active--;
      l.waiters.shift()?.();
    };
    try {
      for (;;) {
        signal?.throwIfAborted();
        if (l.active >= rule.concurrency) {
          await new Promise<void>((r) => l.waiters.push(r));
          continue;
        }
        const now = this.clock.now();
        l.starts = l.starts.filter((t) => t > now - WINDOW_MS);
        if (l.starts.length < rule.rpm) {
          l.starts.push(now);
          l.active++;
          return release;
        }
        const wait = l.starts[0]! + WINDOW_MS - now;
        if (wait > this.maxWaitMs) throw new RateLimitWaitError(key, wait);
        await this.clock.sleep(wait, signal);
      }
    } catch (e) {
      // 起こされたのに枠を取らずに抜ける場合は、次の待ち手に順番を回す。
      if (l.active < rule.concurrency) l.waiters.shift()?.();
      throw e;
    }
  }
}

/** モデル ID の最初の `/` より前（provider）。 */
export function providerOf(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : model;
}

/** 呼び出しごとに予算を 1 つ使い、limiter があれば provider の枠を取ってから内側を呼ぶ。 */
export class RateLimitedLlm implements LlmClient {
  private readonly inner: LlmClient;
  private readonly limiter: RateLimiter | null;
  private readonly budget: CallBudget;

  constructor(inner: LlmClient, limiter: RateLimiter | null, budget: CallBudget) {
    this.inner = inner;
    this.limiter = limiter;
    this.budget = budget;
  }

  async complete(model: string, prompt: ChatPrompt, options: LlmOptions): Promise<string> {
    const release = this.limiter ? await this.limiter.acquire(providerOf(model), options.signal) : () => {};
    try {
      this.budget.take();
      return await this.inner.complete(model, prompt, options);
    } finally {
      release();
    }
  }
}

export function rateLimiterFor(h: HarnessConfig, clock?: Clock): RateLimiter {
  return new RateLimiter(h.rate_limits.providers, h.rate_limits.max_wait_ms, clock);
}
