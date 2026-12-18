import type { RunError } from "./types.ts";

export type Stage = "seed" | "facet" | "generate" | "gate" | "critic" | "evaluate" | "store";

export type Progress = (stage: Stage, message: string) => void;

/** 1 実行の進行状態とエラーの記録。 */
export class RunState {
  readonly runId: string;
  readonly errors: RunError[] = [];
  stage: Stage = "seed";
  private readonly onProgress: Progress;

  constructor(runId: string, onProgress: Progress = () => {}) {
    this.runId = runId;
    this.onProgress = onProgress;
  }

  enter(stage: Stage, message = ""): void {
    this.stage = stage;
    if (message) this.onProgress(stage, message);
  }

  log(message: string): void {
    this.onProgress(this.stage, message);
  }

  recordError(error: unknown, model?: string): void {
    const message = error instanceof Error ? error.message : String(error);
    this.errors.push({ stage: this.stage, ...(model ? { model } : {}), message });
    this.onProgress(this.stage, `error${model ? ` [${model}]` : ""}: ${message}`);
  }
}

export type RetryOptions = { retries: number; baseDelayMs?: number; signal?: AbortSignal };

/** 指数バックオフ付きリトライ。最後の失敗をそのまま投げる。`retryable: false` を持つエラー（予算切れなど）は再試行しない。 */
export async function withRetry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const base = opts.baseDelayMs ?? 1000;
  let lastError: unknown;
  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error("aborted");
    try {
      return await fn(attempt);
    } catch (e) {
      lastError = e;
      if ((e as { retryable?: unknown } | null)?.retryable === false) break;
      if (attempt < opts.retries) await new Promise((r) => setTimeout(r, base * 2 ** attempt));
    }
  }
  throw lastError;
}
