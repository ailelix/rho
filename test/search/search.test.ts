import { describe, expect, test } from "bun:test";
import { formatSearchHits, MAX_SEARCH_RESULTS, searchWeb, webSearchTool } from "../../src/search/search.ts";

describe("searchWeb", () => {
  test("duckduckgo uses ts-duckduckgo-search, trims and clamps results", async () => {
    let seenQuery = "";
    let seenOpts: { maxResults?: number; signal?: AbortSignal } | undefined;
    const hits = await searchWeb("  bun test  ", { provider: "duckduckgo" }, {
      maxResults: 99,
      ddg: async (q, opts) => {
        seenQuery = q;
        seenOpts = opts;
        return Array.from({ length: 12 }, (_, i) => ({
          title: `  Title  ${i}  `,
          url: `https://example.com/${i}`,
          description: `  Snippet \n ${i} `,
        }));
      },
    });
    expect(seenQuery).toBe("bun test");
    expect(seenOpts?.maxResults).toBe(MAX_SEARCH_RESULTS);
    expect(hits).toHaveLength(MAX_SEARCH_RESULTS);
    expect(hits[0]).toEqual({ title: "Title 0", url: "https://example.com/0", snippet: "Snippet 0" });
  });

  test("brave sends subscription token header and reads web.results", async () => {
    let seenUrl = "";
    let seenToken = "";
    const hits = await searchWeb("rho agent", { provider: "brave", apiKeyEnv: "BRAVE_API_KEY", apiKey: "brave-secret" }, {
      maxResults: 3,
      fetch: async (input, init) => {
        seenUrl = String(input);
        seenToken = (init?.headers as Record<string, string>)["X-Subscription-Token"] ?? "";
        return Response.json({
          web: {
            results: [
              { title: "Rho Docs", url: "https://rho.example/docs", description: "Getting started" },
            ],
          },
        });
      },
    });
    expect(seenUrl).toBe("https://api.search.brave.com/res/v1/web/search?q=rho+agent&count=3");
    expect(seenToken).toBe("brave-secret");
    expect(hits).toEqual([{ title: "Rho Docs", url: "https://rho.example/docs", snippet: "Getting started" }]);
  });

  test("searxng requests format=json on configured base_url without trailing double slash", async () => {
    let seenUrl = "";
    const hits = await searchWeb("typescript", { provider: "searxng", baseUrl: "http://127.0.0.1:8080/" }, {
      fetch: async (input) => {
        seenUrl = String(input);
        return Response.json({
          results: [{ title: "TS", url: "https://typescriptlang.org", content: "TypeScript language" }],
        });
      },
    });
    expect(seenUrl).toBe("http://127.0.0.1:8080/search?q=typescript&format=json");
    expect(hits).toEqual([{ title: "TS", url: "https://typescriptlang.org", snippet: "TypeScript language" }]);
  });

  test("tavily posts JSON with bearer authorization", async () => {
    let seenBody = "";
    let seenAuth = "";
    const hits = await searchWeb("mcp", { provider: "tavily", apiKeyEnv: "TAVILY_API_KEY", apiKey: "tvly-secret" }, {
      maxResults: 2,
      fetch: async (_input, init) => {
        seenAuth = (init?.headers as Record<string, string>).Authorization ?? "";
        seenBody = String(init?.body ?? "");
        return Response.json({
          results: [{ title: "MCP Spec", url: "https://modelcontextprotocol.io", content: "Protocol overview" }],
        });
      },
    });
    expect(seenAuth).toBe("Bearer tvly-secret");
    expect(JSON.parse(seenBody)).toEqual({ query: "mcp", max_results: 2 });
    expect(hits).toEqual([{ title: "MCP Spec", url: "https://modelcontextprotocol.io", snippet: "Protocol overview" }]);
  });

  test("exa posts JSON with x-api-key, joins highlights, and falls back to text when highlights empty", async () => {
    let seenKey = "";
    let seenBody = "";
    const hits = await searchWeb("readability", { provider: "exa", apiKeyEnv: "EXA_API_KEY", apiKey: "exa-secret" }, {
      maxResults: 4,
      fetch: async (_input, init) => {
        seenKey = (init?.headers as Record<string, string>)["x-api-key"] ?? "";
        seenBody = String(init?.body ?? "");
        return Response.json({
          results: [
            { title: "Readability", url: "https://github.com/mozilla/readability", highlights: ["One", "Two"] },
            { title: "Turndown", url: "https://github.com/mixmark-io/turndown", highlights: [], text: "Convert HTML" },
          ],
        });
      },
    });
    expect(seenKey).toBe("exa-secret");
    expect(JSON.parse(seenBody)).toEqual({ query: "readability", numResults: 4, contents: { highlights: true } });
    expect(hits).toEqual([
      { title: "Readability", url: "https://github.com/mozilla/readability", snippet: "One ... Two" },
      { title: "Turndown", url: "https://github.com/mixmark-io/turndown", snippet: "Convert HTML" },
    ]);
  });

  test("errors do not leak API keys and report HTTP errors without fallback", async () => {
    await expect(
      searchWeb("q", { provider: "brave", apiKeyEnv: "BRAVE_API_KEY", apiKey: "secret-abc" }, {
        fetch: async () => new Response("bad secret-abc token", { status: 401, statusText: "Unauthorized" }),
      }),
    ).rejects.toThrow("Brave search failed (HTTP 401 Unauthorized): bad [redacted] token");

    await expect(
      searchWeb("q", { provider: "brave", apiKeyEnv: "BRAVE_API_KEY", apiKey: "cause-secret" }, {
        fetch: async () => { throw new Error("outer", { cause: new Error("bad cause-secret") }); },
      }),
    ).rejects.toThrow("outer: bad [redacted]");

    await expect(searchWeb("q", { provider: "searxng" })).rejects.toThrow("base_url");
    await expect(searchWeb("q", { provider: "tavily", apiKeyEnv: "MY_TAVILY" })).rejects.toThrow("MY_TAVILY");
    await expect(searchWeb("   ", { provider: "duckduckgo" })).rejects.toThrow("empty");
    await expect(searchWeb("q", { provider: "off" })).rejects.toThrow("off");
  });

  test("respects timeout even when backend never listens to signal", async () => {
    await expect(
      searchWeb("q", { provider: "duckduckgo" }, {
        timeoutMs: 25,
        ddg: () => new Promise(() => {}),
      }),
    ).rejects.toThrow(/Timed out/);
  });
});

describe("webSearchTool", () => {
  test("returns formatted text on success and isError on failure or abort", async () => {
    const okTool = webSearchTool({ provider: "duckduckgo" }, {
      ddg: async () => [{ title: "Example", url: "https://example.com", description: "Hello" }],
    });
    const okRes = await okTool.execute("1", { query: "example" }, undefined, undefined, {} as never);
    expect(okRes).toEqual({
      content: [{ type: "text", text: "1. Example\n   https://example.com\n   Hello" }],
      details: undefined,
    });

    const errRes = await okTool.execute("2", { query: "  " }, undefined, undefined, {} as never);
    expect(errRes.isError).toBe(true);
    expect((errRes.content[0] as { text: string }).text).toContain("empty");

    const ctrl = new AbortController();
    const failTool = webSearchTool({ provider: "duckduckgo" }, {
      ddg: async () => {
        ctrl.abort();
        throw new Error("aborted");
      },
    });
    const abortRes = await failTool.execute("3", { query: "test" }, ctrl.signal, undefined, {} as never);
    expect(abortRes.isError).toBe(true);
    expect((abortRes.content[0] as { text: string }).text).toBe("Stopped.");
  });

  test("formatSearchHits handles empty results", () => {
    expect(formatSearchHits([])).toBe("No results found.");
  });
});
