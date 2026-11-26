import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { searchDuckDuckGo } from "ts-duckduckgo-search";
import { Type } from "typebox";
import { SEARCH_KEY_ENV, type SearchConfig } from "../config/load.ts";
import { withTimeoutSignal } from "./abort.ts";

export const DEFAULT_SEARCH_RESULTS = 5;
export const MAX_SEARCH_RESULTS = 10;
export const SEARCH_TIMEOUT_MS = 15_000;

export interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface SearchDeps {
  fetch?: FetchFn;
  ddg?: typeof searchDuckDuckGo;
  timeoutMs?: number;
}

export interface SearchOptions extends SearchDeps {
  maxResults?: number;
  signal?: AbortSignal;
}

const clean = (s: unknown): string => (typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "");

function scrub(text: string, secret?: string): string {
  return secret ? text.replaceAll(secret, "[redacted]") : text;
}

async function readHttpError(provider: string, res: Response): Promise<never> {
  let detail = "";
  try {
    if (res.body) {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (total < 4096) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const slice = total + value.byteLength > 4096 ? value.subarray(0, 4096 - total) : value;
          chunks.push(slice);
          total += slice.byteLength;
          if (total >= 4096) {
            await reader.cancel().catch(() => {});
            break;
          }
        }
      } finally {
        reader.releaseLock();
      }
      const out = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) { out.set(c, off); off += c.byteLength; }
      detail = clean(new TextDecoder("utf-8", { fatal: false }).decode(out)).slice(0, 200);
    }
  } catch {
    detail = "";
  }
  const suffix = detail ? `: ${detail}` : "";
  throw new Error(`${provider} search failed (HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""})${suffix}`);
}

function clampResults(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return DEFAULT_SEARCH_RESULTS;
  return Math.min(MAX_SEARCH_RESULTS, Math.max(1, Math.trunc(n)));
}

function requireKey(cfg: SearchConfig): string {
  if (cfg.apiKey) return cfg.apiKey;
  const envName = cfg.apiKeyEnv ?? SEARCH_KEY_ENV[cfg.provider] ?? "API key";
  throw new Error(`Web search (${cfg.provider}) requires ${envName} in .env or the environment`);
}

/** Searches via the configured single search provider with no fallback chain. */
export async function searchWeb(query: string, cfg: SearchConfig, opts: SearchOptions = {}): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) throw new Error("Search query must not be empty");
  const provider = cfg.provider;
  if (provider === "off") throw new Error("Web search is off");

  const count = clampResults(opts.maxResults);
  const fetchFn: FetchFn = opts.fetch ?? fetch;
  const ddgFn = opts.ddg ?? searchDuckDuckGo;
  const timeoutMs = opts.timeoutMs ?? SEARCH_TIMEOUT_MS;

  try {
    const { value } = await withTimeoutSignal(opts.signal, timeoutMs, async (signal) => {
      switch (provider) {
        case "duckduckgo": {
          const hits = await ddgFn(q, { maxResults: count, signal });
          return hits.slice(0, count).map((r) => ({
            title: clean(r.title) || r.url,
            url: r.url,
            snippet: clean(r.description),
          }));
        }
        case "brave": {
          const apiKey = requireKey(cfg);
          const url = new URL("https://api.search.brave.com/res/v1/web/search");
          url.searchParams.set("q", q);
          url.searchParams.set("count", String(count));
          const res = await fetchFn(url, {
            headers: { Accept: "application/json", "X-Subscription-Token": apiKey },
            signal,
          });
          if (!res.ok) await readHttpError("Brave", res);
          const data = (await res.json()) as { web?: { results?: { title?: string; url?: string; description?: string }[] } };
          const list = Array.isArray(data.web?.results) ? data.web!.results : [];
          return list
            .filter((r) => typeof r.url === "string" && r.url)
            .slice(0, count)
            .map((r) => ({ title: clean(r.title) || r.url!, url: r.url!, snippet: clean(r.description) }));
        }
        case "searxng": {
          if (!cfg.baseUrl) throw new Error("Web search (searxng) requires [search] base_url");
          const url = new URL(`${cfg.baseUrl.replace(/\/+$/, "")}/search`);
          url.searchParams.set("q", q);
          url.searchParams.set("format", "json");
          const res = await fetchFn(url, { headers: { Accept: "application/json" }, signal });
          if (!res.ok) await readHttpError("SearXNG", res);
          const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
          const list = Array.isArray(data.results) ? data.results : [];
          return list
            .filter((r) => typeof r.url === "string" && r.url)
            .slice(0, count)
            .map((r) => ({ title: clean(r.title) || r.url!, url: r.url!, snippet: clean(r.content) }));
        }
        case "tavily": {
          const apiKey = requireKey(cfg);
          const res = await fetchFn("https://api.tavily.com/search", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({ query: q, max_results: count }),
            signal,
          });
          if (!res.ok) await readHttpError("Tavily", res);
          const data = (await res.json()) as { results?: { title?: string; url?: string; content?: string }[] };
          const list = Array.isArray(data.results) ? data.results : [];
          return list
            .filter((r) => typeof r.url === "string" && r.url)
            .slice(0, count)
            .map((r) => ({ title: clean(r.title) || r.url!, url: r.url!, snippet: clean(r.content) }));
        }
        case "exa": {
          const apiKey = requireKey(cfg);
          const res = await fetchFn("https://api.exa.ai/search", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Accept: "application/json",
              "x-api-key": apiKey,
            },
            body: JSON.stringify({ query: q, numResults: count, contents: { highlights: true } }),
            signal,
          });
          if (!res.ok) await readHttpError("Exa", res);
          const data = (await res.json()) as {
            results?: { title?: string; url?: string; highlights?: string[]; text?: string }[];
          };
          const list = Array.isArray(data.results) ? data.results : [];
          return list
            .filter((r) => typeof r.url === "string" && r.url)
            .slice(0, count)
            .map((r) => {
              const highlights = Array.isArray(r.highlights) ? clean(r.highlights.join(" ... ")) : "";
              return {
                title: clean(r.title) || r.url!,
                url: r.url!,
                snippet: highlights || clean(r.text),
              };
            });
        }
      }
    });
    return value;
  } catch (err) {
    const e = err instanceof Error ? err : new Error(String(err));
    const msg = e.cause instanceof Error && !e.message.includes(e.cause.message) ? `${e.message}: ${e.cause.message}` : e.message;
    throw new Error(scrub(msg, cfg.apiKey));
  }
}

export function formatSearchHits(hits: SearchHit[]): string {
  if (hits.length === 0) return "No results found.";
  return hits
    .map((h, i) => {
      const lines = [`${i + 1}. ${h.title}`, `   ${h.url}`];
      if (h.snippet) lines.push(`   ${h.snippet}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

const searchParams = Type.Object({
  query: Type.String({ description: "The search query" }),
  max_results: Type.Optional(Type.Number({ description: `Maximum number of results to return (default ${DEFAULT_SEARCH_RESULTS}, max ${MAX_SEARCH_RESULTS})` })),
});

const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
  ...(isError ? { isError } : {}),
});

/** `web_search(query, max_results?)`: web search through the configured provider. */
export function webSearchTool(cfg: SearchConfig, deps: SearchDeps = {}): ToolDefinition<typeof searchParams> {
  return {
    name: "web_search",
    label: "Web search",
    description: `Search the web using ${cfg.provider}. Returns titles, URLs, and short snippets.`,
    parameters: searchParams,
    async execute(_id, args, signal) {
      try {
        const hits = await searchWeb(args.query, cfg, { ...deps, maxResults: args.max_results, signal });
        return result(formatSearchHits(hits));
      } catch (err) {
        if (signal?.aborted) return result("Stopped.", true);
        return result((err as Error).message, true);
      }
    },
  };
}
