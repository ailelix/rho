export type Highlight = (code: string, lang: string, dark: boolean) => Promise<string | undefined>;

export interface HighlightQueue {
  /** Cached result, or one queued run; identical in-flight requests share one run. */
  request(code: string, lang: string, dark: boolean): Promise<string | undefined>;
  /** Synchronous cache lookup; undefined when not cached. */
  cached(code: string, lang: string, dark: boolean): string | undefined;
}

export interface HighlightQueueOptions {
  maxEntries?: number;
  yieldToEventLoop?: () => Promise<void>;
}

const DEFAULT_MAX_ENTRIES = 200;

function defaultYieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function cacheKey(code: string, lang: string, dark: boolean): string {
  return `${dark ? 1 : 0}:${lang.length}:${lang}:${code}`;
}

interface QueuedHighlight {
  key: string;
  code: string;
  lang: string;
  dark: boolean;
  resolve: (value: string | undefined) => void;
}

/**
 * Serializes Shiki highlight calls (at most one in flight, yielding to the event loop between
 * items in a burst) and keeps a bounded LRU cache keyed by (lang, dark, code).
 */
export function createHighlightQueue(
  highlight: Highlight,
  opts: HighlightQueueOptions = {},
): HighlightQueue {
  const maxEntries = opts.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const yieldToEventLoop = opts.yieldToEventLoop ?? defaultYieldToEventLoop;

  const cache = new Map<string, string>();
  const inFlight = new Map<string, Promise<string | undefined>>();
  const queue: QueuedHighlight[] = [];
  let running = false;

  function touchCache(key: string): string | undefined {
    const hit = cache.get(key);
    if (hit === undefined) return undefined;
    cache.delete(key);
    cache.set(key, hit);
    return hit;
  }

  function storeCache(key: string, html: string): void {
    if (maxEntries <= 0) return;
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= maxEntries) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    cache.set(key, html);
  }

  async function drain(): Promise<void> {
    if (running) return;
    running = true;
    let first = true;
    try {
      while (queue.length > 0) {
        const item = queue.shift()!;
        if (!first) {
          await yieldToEventLoop();
        }
        first = false;

        let result: string | undefined;
        try {
          result = touchCache(item.key);
          if (result === undefined) {
            result = await highlight(item.code, item.lang, item.dark);
            if (typeof result === "string") {
              storeCache(item.key, result);
            }
          }
        } catch {
          result = undefined;
        } finally {
          inFlight.delete(item.key);
        }
        item.resolve(result);
      }
    } finally {
      running = false;
      if (queue.length > 0) {
        void drain();
      }
    }
  }

  return {
    cached(code: string, lang: string, dark: boolean): string | undefined {
      return touchCache(cacheKey(code, lang, dark));
    },

    request(code: string, lang: string, dark: boolean): Promise<string | undefined> {
      const key = cacheKey(code, lang, dark);
      const hit = touchCache(key);
      if (hit !== undefined) return Promise.resolve(hit);

      const existing = inFlight.get(key);
      if (existing) return existing;

      let resolve!: (value: string | undefined) => void;
      const promise = new Promise<string | undefined>((r) => {
        resolve = r;
      });
      inFlight.set(key, promise);
      queue.push({ key, code, lang, dark, resolve });
      void drain();
      return promise;
    },
  };
}
