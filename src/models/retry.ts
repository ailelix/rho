/**
 * Exponential backoff retries and fallback iteration for direct model calls (approval, vision),
 * matching pi AgentSession retry cadence: up to 3 retries at 2s, 4s, 8s for 429/5xx/overloaded.
 */

import type { ModelRef } from "./ref.ts";
import type { ResolvedRole } from "./roles.ts";

export interface RetryOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  signal?: AbortSignal;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (attempt: number, maxRetries: number, delayMs: number, message: string) => void;
}

const TRANSIENT_RE = /\b(?:429|500|502|503|504|529)\b|overload(?:ed)?|rate[-_\s]*limit(?:ed|ing)?|too many requests|service unavailable|temporarily unavailable|bad gateway|gateway timeout|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i;

/** Whether an error message looks like a transient overload / 429 / 5xx failure worth retrying. */
export function isTransientError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error);
  return TRANSIENT_RE.test(msg);
}

/** Normalize either a bare ModelRef or a ResolvedRole into an ordered `[primary, ...fallback]` list. */
export function roleRefs(role: ModelRef | Pick<ResolvedRole, "primary" | "fallback">): ModelRef[] {
  return "primary" in role ? [role.primary, ...role.fallback] : [role];
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("aborted"));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Call `fn()` with up to `maxRetries` (default 3) exponential-backoff retries (`baseDelayMs * 2^(attempt-1)`,
 * default 2s, 4s, 8s) when the failure is a transient 429 / 5xx / overload error.
 */
export async function retryWithBackoff<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const maxRetries = opts.maxRetries ?? 3;
  const baseDelayMs = opts.baseDelayMs ?? 2000;
  const sleep = opts.sleep ?? abortableSleep;
  let attempt = 0;
  while (true) {
    if (opts.signal?.aborted) throw new Error("aborted");
    try {
      return await fn();
    } catch (err) {
      if (opts.signal?.aborted || attempt >= maxRetries || !isTransientError(err)) throw err;
      attempt++;
      const delayMs = baseDelayMs * (2 ** (attempt - 1));
      const msg = err instanceof Error ? err.message : String(err);
      opts.onRetry?.(attempt, maxRetries, delayMs, msg);
      await sleep(delayMs, opts.signal);
    }
  }
}
