import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import { lookup } from "node:dns/promises";
import TurndownService from "turndown";
import { Type } from "typebox";
import { ipInCidr, isLoopbackHost, parseIp } from "../utils/net.ts";
import { withTimeoutSignal } from "./abort.ts";

export const DEFAULT_FETCH_CHARS = 20_000;
export const MAX_FETCH_CHARS = 50_000;
export const FETCH_TIMEOUT_MS = 20_000;
export const MAX_FETCH_BYTES = 2 * 1024 * 1024;
export const MAX_HTML_CHARS = 512 * 1024;
const MAX_REDIRECTS = 10;

const PRIVATE_CIDRS = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "::/128",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
];

export type FetchFn = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface FetchDeps {
  fetch?: FetchFn;
  timeoutMs?: number;
  maxBytes?: number;
  maxHtmlChars?: number;
  blockPrivate?: boolean;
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
  htmlTruncated?: boolean;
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
    // Readability mutates the DOM in-place; clone once so fallback reuses the single parseHTML result.
    const readableDoc = document.cloneNode(true);
    const article = new Readability(readableDoc as unknown as Document).parse();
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
    for (const el of document.querySelectorAll("script, style, noscript, svg, template")) {
      el.remove();
    }
    const root = document.querySelector("main") ?? document.body ?? document.documentElement;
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

function isPrivateIpOrHost(hostname: string): boolean {
  const h = hostname.trim().replace(/^\[|\]$/g, "").toLowerCase();
  if (!h) return true;
  if (isLoopbackHost(h) || h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) {
    return true;
  }
  if (parseIp(h)) {
    return PRIVATE_CIDRS.some((cidr) => ipInCidr(h, cidr));
  }
  return false;
}

async function assertPublicUrl(url: URL, customFetch: boolean): Promise<void> {
  if (isPrivateIpOrHost(url.hostname)) {
    throw new Error(`Refused private or loopback host: ${url.hostname}`);
  }
  if (!customFetch && !parseIp(url.hostname)) {
    let addrs: { address: string }[];
    try {
      addrs = await lookup(url.hostname, { all: true });
    } catch {
      return; // Let fetch report DNS failure normally.
    }
    for (const a of addrs) {
      if (isPrivateIpOrHost(a.address)) {
        throw new Error(`Refused private or loopback address for ${url.hostname}`);
      }
    }
  }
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

/** Fetches an http(s) URL (optionally blocking loopback/private targets) and extracts bounded readable text. */
export async function fetchWeb(rawUrl: string, opts: FetchOptions = {}): Promise<FetchResult> {
  const initialUrl = assertHttpUrl(rawUrl);
  const customFetch = Boolean(opts.fetch);
  const fetchFn: FetchFn = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? MAX_FETCH_BYTES;
  const maxHtmlChars = opts.maxHtmlChars ?? MAX_HTML_CHARS;
  const maxChars = clampChars(opts.maxChars);
  const blockPrivate = Boolean(opts.blockPrivate);

  const { value } = await withTimeoutSignal(opts.signal, timeoutMs, async (signal) => {
    const headers = {
      "User-Agent": "rho/1.0",
      Accept: "text/html,application/xhtml+xml,text/plain,application/json,application/xml;q=0.9,*/*;q=0.8",
    };

    let currentUrl = initialUrl;
    let res: Response;
    if (blockPrivate) {
      let hops = 0;
      for (;;) {
        await assertPublicUrl(currentUrl, customFetch);
        res = await fetchFn(currentUrl, { headers, redirect: "manual", signal });
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get("location");
          await res.body?.cancel().catch(() => {});
          if (!loc) break;
          if (++hops > MAX_REDIRECTS) throw new Error("Too many redirects");
          currentUrl = assertHttpUrl(new URL(loc, currentUrl).href);
          continue;
        }
        break;
      }
    } else {
      res = await fetchFn(currentUrl, { headers, redirect: "follow", signal });
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""} fetching ${currentUrl.href}`);
    }

    const finalParsed = res.url ? assertHttpUrl(res.url) : currentUrl;
    if (blockPrivate) await assertPublicUrl(finalParsed, customFetch);
    const finalUrl = finalParsed.href;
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
    let htmlTruncated = false;

    if (looksHtml(mime, rawText)) {
      let htmlInput = rawText;
      if (htmlInput.length > maxHtmlChars) {
        htmlInput = htmlInput.slice(0, maxHtmlChars);
        htmlTruncated = true;
      }
      const extracted = extractHtmlMarkdown(htmlInput);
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
      ...(htmlTruncated ? { htmlTruncated } : {}),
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
  const maxHtmlChars = deps.maxHtmlChars ?? MAX_HTML_CHARS;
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
        if (res.htmlTruncated) notes.push(`HTML exceeded ${maxHtmlChars} characters and was cut before parsing`);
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
