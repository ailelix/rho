import { describe, expect, test } from "bun:test";
import { fetchWeb, webFetchTool } from "../../src/search/fetch.ts";

describe("fetchWeb", () => {
  test("extracts article HTML into markdown using Readability + Turndown", async () => {
    const html = `<!doctype html>
      <html>
        <head><title>Article Title</title></head>
        <body>
          <nav><a href="/">Home</a><a href="/about">About</a></nav>
          <main>
            <article>
              <h1>Article Title</h1>
              <p>First meaningful paragraph explaining the architecture of the system in detail so Readability keeps it.</p>
              <p>Second paragraph with <a href="https://example.com/ref">a reference link</a> and <code>inlineCode()</code>.</p>
              <pre><code>const x = 1;</code></pre>
            </article>
          </main>
          <footer>Copyright 2026</footer>
        </body>
      </html>`;
    const res = await fetchWeb("https://example.com/post", {
      fetch: async () => new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    expect(res.url).toBe("https://example.com/post");
    expect(res.contentType).toBe("text/html");
    expect(res.text).toContain("# Article Title");
    expect(res.text).toContain("First meaningful paragraph");
    expect(res.text).toContain("[a reference link](https://example.com/ref)");
    expect(res.text).toContain("const x = 1;");
    expect(res.truncated).toBe(false);
    expect(res.bytesTruncated).toBe(false);
  });

  test("falls back cleanly when Readability returns null on minimal HTML", async () => {
    const html = `<html><head><title>Tiny</title></head><body><script>evil()</script><p>Just one line.</p></body></html>`;
    const res = await fetchWeb("http://example.org", {
      fetch: async () => new Response(html, { headers: { "content-type": "text/html" } }),
    });
    expect(res.text).toContain("# Tiny");
    expect(res.text).toContain("Just one line.");
    expect(res.text).not.toContain("evil()");
  });

  test("formats JSON and preserves plain text; rejects binary content types and null bytes", async () => {
    const json = await fetchWeb("https://example.com/data.json", {
      fetch: async () => new Response('{"ok":true,"n":2}', { headers: { "content-type": "application/json" } }),
    });
    expect(json.text).toBe('{\n  "ok": true,\n  "n": 2\n}');

    const txt = await fetchWeb("https://example.com/notes.txt", {
      fetch: async () => new Response("hello\r\n\r\n\r\nworld", { headers: { "content-type": "text/plain" } }),
    });
    expect(txt.text).toBe("hello\n\nworld");

    await expect(
      fetchWeb("https://example.com/file.pdf", {
        fetch: async () => new Response("...", { headers: { "content-type": "application/pdf" } }),
      }),
    ).rejects.toThrow("Unsupported content type: application/pdf");

    await expect(
      fetchWeb("https://example.com/blob", {
        fetch: async () => new Response(new Uint8Array([0x41, 0x00, 0x42])),
      }),
    ).rejects.toThrow("binary");
  });

  test("caps downloaded bytes and output characters", async () => {
    const chunks = [
      new TextEncoder().encode("A".repeat(100)),
      new TextEncoder().encode("B".repeat(100)),
      new TextEncoder().encode("C".repeat(100)),
    ];
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctrl) {
        const next = chunks.shift();
        if (next) ctrl.enqueue(next);
        else ctrl.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const res = await fetchWeb("https://example.com/huge.txt", {
      maxBytes: 150,
      maxChars: 120,
      fetch: async () => new Response(stream, { headers: { "content-type": "text/plain" } }),
    });
    expect(cancelled).toBe(true);
    expect(res.bytesTruncated).toBe(true);
    expect(res.truncated).toBe(true);
    expect(res.text).toHaveLength(120);
    expect(res.text.startsWith("A".repeat(100) + "B".repeat(20))).toBe(true);
  });

  test("rejects non-http(s) URLs and respects timeouts", async () => {
    await expect(fetchWeb("file:///etc/passwd")).rejects.toThrow(/Only http/);
    await expect(fetchWeb("not a url")).rejects.toThrow(/Invalid URL/);
    await expect(
      fetchWeb("https://example.com/slow", {
        timeoutMs: 25,
        fetch: (_u, init) => new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      }),
    ).rejects.toThrow(/Timed out/);
  });

  test("handles HTML5 documents without explicit body/html tags, raw fragments, svg removal, and charsets", async () => {
    const bareDoc = await fetchWeb("https://example.com/doc", {
      fetch: async () => new Response("<!doctype html><title>Bare Doc</title><p>Content without body tag.</p>", {
        headers: { "content-type": "text/html" },
      }),
    });
    expect(bareDoc.text).toContain("# Bare Doc");
    expect(bareDoc.text).toContain("Content without body tag.");

    const headOnly = await fetchWeb("https://example.com/head-only", {
      fetch: async () => new Response("<!doctype html><head><title>Head Doc</title></head><p>After head.</p>", {
        headers: { "content-type": "text/html" },
      }),
    });
    expect(headOnly.text).toContain("# Head Doc");
    expect(headOnly.text).toContain("After head.");

    const fragment = await fetchWeb("https://example.com/frag", {
      fetch: async () => new Response("<p>Just a fragment.</p>", { headers: { "content-type": "text/html" } }),
    });
    expect(fragment.text).toBe("Just a fragment.");

    const withSvg = await fetchWeb("https://example.com/svg", {
      fetch: async () => new Response(
        "<html><body><main><article><h1>Title</h1><svg><text>SVG-TEXT</text></svg><p>First meaningful paragraph for Readability article body.</p></article></main></body></html>",
        { headers: { "content-type": "text/html" } },
      ),
    });
    expect(withSvg.text).toContain("First meaningful paragraph");
    expect(withSvg.text).not.toContain("SVG-TEXT");

    const latin1 = new Uint8Array([0x43, 0x61, 0x66, 0xe9]); // "Café" in ISO-8859-1
    const decoded = await fetchWeb("https://example.com/latin", {
      fetch: async () => new Response(latin1, { headers: { "content-type": "text/plain; charset=iso-8859-1" } }),
    });
    expect(decoded.text).toBe("Café");
  });

  test("webFetchTool reports truncation, empty responses, and HTTP errors cleanly", async () => {
    const huge = webFetchTool({
      maxBytes: 10,
      fetch: async () => new Response("0123456789abcdef", { headers: { "content-type": "text/plain" } }),
    });
    const trunc = await huge.execute("1", { url: "https://example.com/a", max_chars: 5 }, undefined, undefined, {} as never);
    expect(trunc.isError).toBeUndefined();
    const truncText = (trunc.content[0] as { text: string }).text;
    expect(truncText).toContain("response exceeded 10 bytes");
    expect(truncText).toContain("output truncated at 5 characters");

    const empty = webFetchTool({ fetch: async () => new Response("", { headers: { "content-type": "text/plain" } }) });
    const emptyRes = await empty.execute("2", { url: "https://example.com/empty" }, undefined, undefined, {} as never);
    expect((emptyRes.content[0] as { text: string }).text).toContain("(empty response)");

    const fail = webFetchTool({ fetch: async () => new Response("nope", { status: 404, statusText: "Not Found" }) });
    const failRes = await fail.execute("3", { url: "https://example.com/missing" }, undefined, undefined, {} as never);
    expect(failRes.isError).toBe(true);
    expect((failRes.content[0] as { text: string }).text).toContain("HTTP 404 Not Found");
  });

  test("allows loopback addresses and returns readable page via live Bun server", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/redirect") return Response.redirect(`${url.origin}/page`, 302);
        return new Response(
          "<html><head><title>Local App</title></head><body><main><h1>Local App</h1><p>Running on loopback port.</p></main></body></html>",
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    try {
      const tool = webFetchTool();
      const res = await tool.execute("1", { url: `http://127.0.0.1:${server.port}/redirect` }, undefined, undefined, {} as never);
      expect(res.isError).toBeUndefined();
      const text = (res.content[0] as { text: string }).text;
      expect(text).toContain(`URL: http://127.0.0.1:${server.port}/page`);
      expect(text).toContain("# Local App");
      expect(text).toContain("Running on loopback port.");
    } finally {
      server.stop(true);
    }
  });

  test("truncates huge HTML before DOM parsing, reports note, and blocks private/redirect targets when blockPrivate is set", async () => {
    const big = `<html><body><article>${"<p>hello world content</p>".repeat(500)}</article></body></html>`;
    const res = await fetchWeb("https://example.com/big", {
      maxHtmlChars: 200,
      fetch: async () => new Response(big, { headers: { "content-type": "text/html" } }),
    });
    expect(res.htmlTruncated).toBe(true);

    const tool = webFetchTool({
      maxHtmlChars: 200,
      fetch: async () => new Response(big, { headers: { "content-type": "text/html" } }),
    });
    const out = await tool.execute("1", { url: "https://example.com/big" }, undefined, undefined, {} as never);
    expect((out.content[0] as { text: string }).text).toContain("[HTML exceeded 200 characters and was cut before parsing]");

    // blockPrivate rejects loopback/private literals and public -> loopback redirects
    await expect(fetchWeb("http://127.0.0.1:8080/x", { blockPrivate: true, fetch: async () => new Response("no") }))
      .rejects.toThrow(/loopback|private/i);
    await expect(fetchWeb("http://10.0.0.1/x", { blockPrivate: true, fetch: async () => new Response("no") }))
      .rejects.toThrow(/loopback|private/i);
    await expect(fetchWeb("http://169.254.169.254/latest", { blockPrivate: true, fetch: async () => new Response("no") }))
      .rejects.toThrow(/loopback|private/i);

    const redirTool = webFetchTool({
      blockPrivate: true,
      fetch: async (input) => {
        if (String(input).startsWith("https://public.example")) {
          return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9000/secret" } });
        }
        return new Response("leaked");
      },
    });
    const r = await redirTool.execute("2", { url: "https://public.example/start" }, undefined, undefined, {} as never);
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toMatch(/loopback|private/i);
  });
});
