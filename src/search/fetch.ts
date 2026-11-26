import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { Type } from "typebox";
import { withTimeoutSignal } from "./abort.ts";

export const DEFAULT_FETCH_CHARS = 20_000;
export const MAX_FETCH_CHARS = 50_000;
export const FETCH_TIMEOUT_MS = 20_000;
export const MAX_FETCH_BYTES = 2 * 1024 * 1024;

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface FetchDeps {
  fetch?: FetchFn;
  timeoutMs?: number;
  maxBytes?: number;
}

export interface FetchOptions extends FetchDeps {
  maxChars?: number;
  signal?: AbortSignal;
}

export interface FetchResult {
  url: string;
  contentType: string;
  title?: string;
  text: string;
  truncated: boolean;
  bytesTruncated: boolean;
}

const cleanLine = (s: string): string => s.replace(/\s+/g, " ").trim();

const normalizeSpace = (s: string): string =>
  s
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

function clampChars(n: number | undefined): number {
  if (n === undefined || !Number.isFinite(n)) return DEFAULT_FETCH_CHARS;
  return Math.min(MAX_FETCH_CHARS, Math.max(1, Math.trunc(n)));
}

function parseContentType(header: string | null): { mime: string; charset: string } {
  if (!header) return { mime: "", charset: "utf-8" };
  const [rawMime, ...params] = header.split(";");
  const mime = (rawMime ?? "").trim().toLowerCase();
  let charset = "utf-8";
  for (const p of params) {
    const m = /^\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(p);
    const val = m?.[1] ?? m?.[2] ?? m?.[3];
    if (val) {
      charset = val.trim();
      break;
    }
  }
  return { mime, charset };
}

function isSupportedMime(mime: string): boolean {
  if (mime === "") return true;
  if (mime.startsWith("text/")) return true;
  if (mime === "application/xhtml+xml" || mime === "application/json" || mime === "application/xml") return true;
  if (mime === "application/javascript" || mime === "application/x-javascript") return true;
  if (mime === "application/yaml" || mime === "application/x-yaml") return true;
  return mime.endsWith("+json") || mime.endsWith("+xml");
}

function looksHtml(mime: string, text: string): boolean {
  if (mime === "text/html" || mime === "application/xhtml+xml") return true;
  return mime === "" && /^\s*(?:<!doctype\s+html\b|<html\b)/i.test(text.slice(0, 512));
}

function decodeBytes(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function readBoundedBytes(res: Response, maxBytes: number, signal?: AbortSignal): Promise<{ bytes: Uint8Array; bytesTruncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(0), bytesTruncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let bytesTruncated = false;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        total = maxBytes;
        bytesTruncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return { bytes: out, bytesTruncated };
}

function makeTurndown(): TurndownService {
  const td = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
  });
  td.remove(["script", "style", "noscript", "template"]);
  td.addRule("stripSvg", { filter: (node) => node.nodeName.toLowerCase() === "svg", replacement: () => "" });
  return td;
}

/**
 * Ensures HTML5 documents that omit optional `<html>`/`<body>` tags or raw HTML fragments produce a
 * populated `document.body` under linkedom instead of an empty root.
 */
function ensureHtmlBody(html: string): string {
  if (/<body\b/i.test(html)) return html;
  const doc = parseHTML(html).document;
  if (cleanLine(doc.body?.textContent ?? "")) return html;
  const withoutDoctype = html.replace(/^\s*<!doctype[^>]*>/i, "");
  const withoutRoot = withoutDoctype.replace(/<\/?html\b[^>]*>/gi, "");
  if (/<\/head>/i.test(withoutRoot)) {
    return `<!doctype html><html>${withoutRoot.replace(/<\/head>/i, "</head><body>")}</body></html>`;
  }
  return `<!doctype html><html><body>${withoutRoot}</body></html>`;
}

function extractHtmlMarkdown(html: string): { title?: string; text: string } {
  const normalized = ensureHtmlBody(html);
  const td = makeTurndown();
  const { document } = parseHTML(normalized);
  const docTitle = cleanLine(document.title || document.querySelector("title")?.textContent || "");

  let title = docTitle;
  let markdown = "";

  try {
    const article = new Readability(document as unknown as Document).parse();
    if (article) {
      const articleTitle = cleanLine(article.title ?? "");
      if (articleTitle) title = articleTitle;
      if (article.content) {
        markdown = normalizeSpace(td.turndown(article.content));
      } else if (article.textContent) {
        markdown = normalizeSpace(article.textContent);
      }
    }
  } catch {
    // Fall through to clean DOM conversion if Readability fails on malformed HTML.
  }

  if (!markdown) {
    const fallbackDoc = parseHTML(normalized).document;
    for (const el of fallbackDoc.querySelectorAll("script, style, noscript, svg, template")) {
      el.remove();
    }
    const root = fallbackDoc.querySelector("main") ?? fallbackDoc.body ?? fallbackDoc.documentElement;
    if (root) {
      markdown = normalizeSpace(td.turndown(root.innerHTML ?? ""));
      if (!markdown && root.textContent) {
        markdown = normalizeSpace(root.textContent);
      }
    }
  }

  if (title && markdown && !markdown.startsWith(`# ${title}`)) {
    markdown = `# ${title}\n\n${markdown}`;
  } else if (title && !markdown) {
    markdown = `# ${title}`;
  }

  return { ...(title ? { title } : {}), text: markdown };
}

function assertHttpUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http:// and https:// URLs are supported (got ${url.protocol})`);
  }
  return url;
}

/** Fetches any http(s) URL (including loopback/private addresses) and extracts bounded readable text. */
export async function fetchWeb(rawUrl: string, opts: FetchOptions = {}): Promise<FetchResult> {
  const url = assertHttpUrl(rawUrl);
  const fetchFn: FetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_FETCH_BYTES;
  const maxChars = clampChars(opts.maxChars);

  const { value } = await withTimeoutSignal(opts.signal, timeoutMs, async (signal) => {
    const res = await fetchFn(url, {
      headers: {
        "User-Agent": "rho/1.0",
        Accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.8",
      },
      redirect: "follow",
      signal,
    });

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""} fetching ${url.href}`);
    }

    const finalUrl = res.url ? assertHttpUrl(res.url).href : url.href;
    const { mime, charset } = parseContentType(res.headers.get("content-type"));
    if (!isSupportedMime(mime)) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Unsupported content type: ${mime}`);
    }

    const { bytes, bytesTruncated } = await readBoundedBytes(res, maxBytes, signal);
    if (bytes.subarray(0, 1024).includes(0)) {
      throw new Error("Response appears to be binary");
    }

    const rawText = decodeBytes(bytes, charset);
    let title: string | undefined;
    let body: string;

    if (looksHtml(mime, rawText)) {
      const extracted = extractHtmlMarkdown(rawText);
      title = extracted.title;
      body = extracted.text;
    } else if (mime === "application/json" || mime.endsWith("+json")) {
      if (!bytesTruncated) {
        try {
          body = JSON.stringify(JSON.parse(rawText), null, 2);
        } catch {
          body = normalizeSpace(rawText);
        }
      } else {
        body = normalizeSpace(rawText);
      }
    } else {
      body = normalizeSpace(rawText);
    }

    let truncated = false;
    if (body.length > maxChars) {
      body = body.slice(0, maxChars).trimEnd();
      truncated = true;
    }

    return {
      url: finalUrl,
      contentType: mime || "text/plain",
      ...(title ? { title } : {}),
      text: body,
      truncated,
      bytesTruncated,
    };
  });

  return value;
}

const fetchParams = Type.Object({
  url: Type.String({ description: "The http:// or https:// URL to fetch" }),
  max_chars: Type.Optional(Type.Number({ description: `Maximum characters to return (default ${DEFAULT_FETCH_CHARS}, max ${MAX_FETCH_CHARS})` })),
});

const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
  ...(isError ? { isError } : {}),
});

/** `web_fetch(url, max_chars?)`: fetch a URL and return readable text bounded in size and time. */
export function webFetchTool(deps: FetchDeps = {}): ToolDefinition<typeof fetchParams> {
  const maxBytes = deps.maxBytes ?? MAX_FETCH_BYTES;
  return {
    name: "web_fetch",
    label: "Fetch web page",
    description: "Fetch an http(s) web page or document and return its readable content (Markdown for HTML, bounded in size and time).",
    parameters: fetchParams,
    async execute(_id, args, signal) {
      try {
        const res = await fetchWeb(args.url, { ...deps, maxChars: args.max_chars, signal });
        const parts = [`URL: ${res.url}`, "", res.text || "(empty response)"];
        const notes: string[] = [];
        if (res.bytesTruncated) notes.push(`response exceeded ${maxBytes} bytes and was truncated before extraction`);
        if (res.truncated) notes.push(`output truncated at ${res.text.length} characters`);
        if (notes.length > 0) parts.push("", `[${notes.join("; ")}]`);
        return result(parts.join("\n"));
      } catch (err) {
        if (signal?.aborted) return result("Stopped.", true);
        return result((err as Error).message, true);
      }
    },
  };
}
