import { createHighlightQueue } from "./highlight-queue.ts";
import {
  escapeHtml,
  isSafeHref,
  normalizeCodeLang,
  scanBlockMath,
  scanInlineMath,
  type MermaidItem,
} from "./rich-text-rules.ts";

function randomNonce(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID().replaceAll("-", "")
    : Math.random().toString(36).slice(2) + Date.now().toString(36);
}

interface CodeBlockTask {
  id: string;
  code: string;
  lang: string;
}

export interface RenderedRichText {
  html: string;
  codeBlocks: CodeBlockTask[];
  mermaids: MermaidItem[];
}

// Lazy singletons loaded on first use so the initial SPA bundle stays lean.
let markedModPromise: Promise<typeof import("marked")> | undefined;
let katexPromise: Promise<typeof import("katex")["default"]> | undefined;
let katexCssLoaded = false;
let shikiCorePromise: Promise<{
  highlight: (code: string, lang: string, dark: boolean) => Promise<string | undefined>;
}> | undefined;
let mermaidPromise: Promise<typeof import("mermaid")["default"]> | undefined;
let mermaidSeq = 0;

async function getMarked() {
  if (!markedModPromise) markedModPromise = import("marked");
  return (await markedModPromise).Marked;
}

async function renderMathHtml(tex: string, display: boolean): Promise<string> {
  if (!katexCssLoaded) {
    katexCssLoaded = true;
    void import("katex/dist/katex.min.css");
  }
  if (!katexPromise) katexPromise = import("katex").then((m) => m.default);
  const katex = await katexPromise;
  try {
    const rendered = katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: "ignore",
    });
    return display ? `<div class="rho-math-display">${rendered}</div>` : rendered;
  } catch {
    return `<code>${escapeHtml(tex)}</code>`;
  }
}

async function highlightWithShikiCore(code: string, lang: string, dark: boolean): Promise<string | undefined> {
  if (!shikiCorePromise) {
    shikiCorePromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRawEngine }, { bundledThemes }, { precompiledLangs }] =
        await Promise.all([
          import("shiki/core"),
          import("shiki/engine/javascript"),
          import("shiki/themes"),
          import("./shiki-langs.ts"),
        ]);
      const highlighter = await createHighlighterCore({
        themes: [bundledThemes["github-light"], bundledThemes["github-dark"]],
        langs: [],
        engine: createJavaScriptRawEngine(),
      });
      const loaded = new Set<string>();
      const loading = new Map<string, Promise<boolean>>();
      return {
        async highlight(src: string, l: string, isDark: boolean): Promise<string | undefined> {
          const loader = Object.hasOwn(precompiledLangs, l) ? precompiledLangs[l] : undefined;
          if (!loader) return undefined;
          if (!loaded.has(l)) {
            let p = loading.get(l);
            if (!p) {
              p = highlighter
                .loadLanguage(loader)
                .then(() => {
                  loaded.add(l);
                  return true;
                })
                .catch(() => false);
              loading.set(l, p);
            }
            if (!(await p)) return undefined;
          }
          try {
            return highlighter.codeToHtml(src, {
              lang: l,
              theme: isDark ? "github-dark" : "github-light",
            });
          } catch {
            return undefined;
          }
        },
      };
    })();
  }
  const helper = await shikiCorePromise;
  return helper.highlight(code, lang, dark);
}

const highlightQueue = createHighlightQueue(highlightWithShikiCore);

export function cachedHighlight(code: string, rawLang: string, dark: boolean): string | undefined {
  const lang = normalizeCodeLang(rawLang);
  if (!lang) return undefined;
  return highlightQueue.cached(code, lang, dark);
}

export async function highlightCodeWithShiki(code: string, rawLang: string, dark: boolean): Promise<string | undefined> {
  const lang = normalizeCodeLang(rawLang);
  if (!lang) return undefined;
  return highlightQueue.request(code, lang, dark);
}

export async function renderMermaidSvg(code: string, dark: boolean): Promise<{ ok: true; svg: string } | { ok: false }> {
  try {
    if (!mermaidPromise) {
      mermaidPromise = import("mermaid").then((m) => m.default);
    }
    const mermaid = await mermaidPromise;
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: dark ? "dark" : "default",
    });
    await mermaid.parse(code);
    const id = `rho-mmd-${++mermaidSeq}`;
    const res = await mermaid.render(id, code);
    return { ok: true, svg: res.svg };
  } catch {
    if (typeof document !== "undefined") {
      document.getElementById(`d${`rho-mmd-${mermaidSeq}`}`)?.remove();
      document.getElementById(`rho-mmd-${mermaidSeq}`)?.remove();
    }
    return { ok: false };
  }
}

/** The host of an image URL that points at another site, or undefined for one on the WebUI's own origin. */
export function externalHost(href: string): string | undefined {
  const base = "http://rho.invalid/";
  try {
    const url = new URL(href.trim(), base);
    return url.origin === new URL(base).origin ? undefined : url.host;
  } catch {
    return "?";
  }
}

export async function renderRichText(
  source: string,
  labels: { copy: string; loadImage?: (host: string) => string },
): Promise<RenderedRichText> {
  const nonce = randomNonce();
  const normalizedSource = source.replace(/\r\n?/g, "\n");
  const MarkedCtor = await getMarked();
  const codeBlocks: CodeBlockTask[] = [];
  const mermaids: MermaidItem[] = [];
  let codeSeq = 0;
  let mmdSeq = 0;

  const instance = new MarkedCtor({
    gfm: true,
    breaks: false,
    async: true,
    renderer: {
      html({ raw }) {
        return escapeHtml(raw);
      },
      link({ href, title, tokens }) {
        const text = this.parser.parseInline(tokens);
        if (!href || !isSafeHref(href)) return text;
        const tAttr = title ? ` title="${escapeHtml(title)}"` : "";
        return `<a href="${escapeHtml(href)}"${tAttr} target="_blank" rel="noopener noreferrer">${text}</a>`;
      },
      image({ href, title, text }) {
        if (!href || !isSafeHref(href)) return escapeHtml(text || "");
        const tAttr = title ? ` title="${escapeHtml(title)}"` : "";
        const host = externalHost(href);
        if (host === undefined) {
          return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text || "")}"${tAttr} loading="lazy" />`;
        }
        // An image on another site loads only when clicked: a reply steered by a prompt injection could otherwise
        // put conversation data in the image URL and send it out the moment the message is shown.
        const label = labels.loadImage ? labels.loadImage(host) : `Load image from ${host}`;
        return `<button type="button" class="rho-ext-img" data-rho-img="${escapeHtml(href)}" data-rho-alt="${escapeHtml(text || "")}"${tAttr}>${escapeHtml(label)}</button>`;
      },
      code({ text, lang }) {
        const rawLang = (lang ?? "").trim();
        if (normalizeCodeLang(rawLang) === "mermaid") {
          const id = `rho-mmd-${nonce}-${mmdSeq++}`;
          mermaids.push({ id, code: text });
          return `<div data-rho-mermaid="${escapeHtml(id)}"></div>\n`;
        }
        const id = `rho-code-${nonce}-${codeSeq++}`;
        codeBlocks.push({ id, code: text, lang: rawLang });
        const langLabel = rawLang ? escapeHtml(rawLang) : "text";
        return [
          `<div class="rho-code-wrap" data-code-id="${id}">`,
          `<div class="rho-code-head">`,
          `<span class="rho-code-lang">${langLabel}</span>`,
          `<button type="button" class="rho-code-copy" data-copy-id="${id}">${escapeHtml(labels.copy)}</button>`,
          `</div>`,
          `<div class="rho-code-body" data-code-body="${id}"><pre><code>${escapeHtml(text)}</code></pre></div>`,
          `</div>`,
        ].join("");
      },
    },
  });

  instance.use({
    extensions: [
      {
        name: "rhoMathBlock",
        level: "block",
        start(src) {
          const idx = src.indexOf("$$");
          return idx >= 0 ? idx : undefined;
        },
        tokenizer(src) {
          const hit = scanBlockMath(src);
          if (!hit) return undefined;
          return { type: "rhoMathBlock", raw: hit.raw, tex: hit.tex, html: "" };
        },
        renderer(token) {
          return `${(token as unknown as { html: string }).html}\n`;
        },
      },
      {
        name: "rhoMathInline",
        level: "inline",
        start(src) {
          const idx = src.indexOf("$");
          return idx >= 0 ? idx : undefined;
        },
        tokenizer(src) {
          const hit = scanInlineMath(src);
          if (!hit) return undefined;
          return { type: "rhoMathInline", raw: hit.raw, display: hit.display, tex: hit.tex, html: "" };
        },
        renderer(token) {
          return (token as unknown as { html: string }).html;
        },
      },
    ],
    async walkTokens(token) {
      if (token.type === "rhoMathBlock") {
        const t = token as unknown as { tex: string; html: string };
        t.html = await renderMathHtml(t.tex, true);
      } else if (token.type === "rhoMathInline") {
        const t = token as unknown as { tex: string; display: boolean; html: string };
        t.html = await renderMathHtml(t.tex, t.display);
      }
    },
  });

  const html = (await instance.parse(normalizedSource)) as string;
  return { html, codeBlocks, mermaids };
}
