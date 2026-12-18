import { closeSync, openSync, rmSync, statSync, writeSync } from "node:fs";

export class LockTimeoutError extends Error {}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

export type LockOptions = { timeoutMs?: number; staleMs?: number; pollMs?: number };

/**
 * `<path>.lock` を排他作成して fn を実行する（プロセス間の読み書き競合を防ぐ）。
 * 持ち主が落ちて残ったロックは staleMs を過ぎたら奪う。fn は同期関数に限る（ロック中に await しない）。
 */
export function withFileLock<T>(path: string, fn: () => T, opts: LockOptions = {}): T {
  const lock = `${path}.lock`;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const staleMs = opts.staleMs ?? 30_000;
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lock, "wx");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > staleMs) rmSync(lock, { force: true });
      } catch {
        // 他のプロセスが消した直後。すぐ取り直す。
      }
      if (Date.now() > deadline) throw new LockTimeoutError(`could not lock ${path} within ${timeoutMs}ms`);
      sleepSync(opts.pollMs ?? 5);
    }
  }
  try {
    writeSync(fd, String(process.pid));
    return fn();
  } finally {
    closeSync(fd);
    rmSync(lock, { force: true });
  }
}
