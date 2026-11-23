/** Time limits for the install path's network calls: one injectable clock, one abort-aware wrapper. */

/** A timer the tests can drive: `after` runs `fn` once in `ms`, and returns a function that cancels it. */
export interface Clock { after(ms: number, fn: () => void): () => void }

export const realClock: Clock = {
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
};

export const STOPPED = "The install was stopped.";

/**
 * Runs `work` with a signal that aborts when the caller's signal does or after `ms`. A timeout rejects
 * with `tooSlow`, a stop with STOPPED, even if `work` ignores its signal.
 */
export async function withLimit<T>(o: { ms: number; tooSlow: string; signal?: AbortSignal; clock?: Clock }, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (o.signal?.aborted) throw new Error(STOPPED); // never start work that is already stopped
  const ctrl = new AbortController();
  let timedOut = false;
  const stopped = new Promise<never>((_, reject) => {
    ctrl.signal.addEventListener("abort", () => reject(new Error(timedOut ? o.tooSlow : STOPPED)), { once: true });
  });
  const onAbort = () => ctrl.abort();
  o.signal?.addEventListener("abort", onAbort, { once: true });
  const cancel = (o.clock ?? realClock).after(o.ms, () => { timedOut = true; ctrl.abort(); });
  try {
    return await Promise.race([work(ctrl.signal), stopped]);
  } finally {
    cancel();
    o.signal?.removeEventListener("abort", onAbort);
  }
}
