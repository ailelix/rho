/** Fetch timeout, abort, and HTTP/HTTPS redirect bounds shared across staging and package fetching. */

export interface Clock { after(ms: number, fn: () => void): () => void }

export const realClock: Clock = {
  after: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
};

export const STOPPED = "The install was stopped.";

const MAX_REDIRECTS = 5;

export interface FetchResponseLike {
  status: number;
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
}

/**
 * Fetches an HTTP or HTTPS URL following up to 5 redirects cleanly across protocols (`http:` / `https:`),
 * rejecting non-HTTP schemes, bad redirect locations, and redirect loops.
 */
export async function fetchUrlWithFinal<R extends FetchResponseLike>(
  url: string,
  o: { fetch?: (u: string, init: { signal?: AbortSignal; redirect: "manual" }) => Promise<R>; signal?: AbortSignal } = {},
): Promise<{ res: R; url: string }> {
  const fn = o.fetch ?? (fetch as unknown as (u: string, init: { signal?: AbortSignal; redirect: "manual" }) => Promise<R>);
  let current = url;
  const seen = new Set<string>();
  for (let hop = 0; ; hop++) {
    let parsed: URL;
    try { parsed = new URL(current); } catch { throw new Error(`Invalid URL: ${current}`); }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`Unsupported URL scheme (${parsed.protocol}); expected http:// or https://`);
    }
    const res = await fn(current, { ...(o.signal ? { signal: o.signal } : {}), redirect: "manual" });
    if (res.status < 300 || res.status >= 400) return { res, url: current };
    const loc = res.headers?.get("location");
    if (!loc) return { res, url: current };
    if (hop >= MAX_REDIRECTS) throw new Error("Too many redirects while fetching the source.");
    try { await res.body?.cancel?.(); } catch { /* body already closed or mocked */ }
    seen.add(current);
    try { current = new URL(loc, current).href; } catch { throw new Error(`Invalid redirect location: ${loc}`); }
    if (seen.has(current)) throw new Error("The source redirected in a loop.");
  }
}

export async function fetchUrl<R extends FetchResponseLike>(
  url: string,
  o: { fetch?: (u: string, init: { signal?: AbortSignal; redirect: "manual" }) => Promise<R>; signal?: AbortSignal } = {},
): Promise<R> {
  return (await fetchUrlWithFinal(url, o)).res;
}

/** Runs `work` with an AbortSignal aborted after `ms` or when caller `signal` aborts; rejects immediately on abort even if `work` ignores the signal. */
export async function withLimit<T>(o: { ms: number; tooSlow: string; signal?: AbortSignal; clock?: Clock }, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (o.signal?.aborted) throw new Error(STOPPED);
  const ac = new AbortController();
  let reason = STOPPED;
  let rejectAbort!: (e: Error) => void;
  const aborted = new Promise<never>((_res, rej) => { rejectAbort = rej; });
  const abortWith = (msg: string) => {
    if (ac.signal.aborted) return;
    reason = msg;
    ac.abort();
    rejectAbort(new Error(msg));
  };
  const cancel = (o.clock ?? realClock).after(o.ms, () => abortWith(o.tooSlow));
  const onStop = () => abortWith(STOPPED);
  o.signal?.addEventListener("abort", onStop, { once: true });
  try {
    return await Promise.race([work(ac.signal), aborted]);
  } catch (e) {
    if (ac.signal.aborted) throw new Error(reason);
    throw e;
  } finally {
    cancel();
    o.signal?.removeEventListener("abort", onStop);
  }
}
