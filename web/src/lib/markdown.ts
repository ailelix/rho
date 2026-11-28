import {
  escapeHtml,
  extractMathAndMermaid,
  isSafeHref,
  normalizeCodeLang,
  type MathItem,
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

async function renderMathMap(items: MathItem[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (items.length === 0) return out;
  if (!katexCssLoaded) {
    katexCssLoaded = true;
    void import("katex/dist/katex.min.css");
  }
  if (!katexPromise) katexPromise = import("katex").then((m) => m.default);
  const katex = await katexPromise;
  for (const item of items) {
    try {
      const rendered = katex.renderToString(item.tex, {
        displayMode: item.display,
        throwOnError: false,
        strict: "ignore",
      });
      out.set(item.id, item.display ? `<div class="rho-math-display">${rendered}</div>` : rendered);
    } catch {
      out.set(item.id, `<code>${escapeHtml(item.tex)}</code>`);
    }
  }
  return out;
}

export async function highlightCodeWithShiki(code: string, rawLang: string, dark: boolean): Promise<string | undefined> {
  const lang = normalizeCodeLang(rawLang);
  if (!lang) return undefined;
  if (!shikiCorePromise) {
    shikiCorePromise = (async () => {
      const [{ createHighlighterCore }, { createJavaScriptRegexEngine }, { bundledThemes }, { bundledLanguages }] =
        await Promise.all([
          import("shiki/core"),
          import("shiki/engine/javascript"),
          import("shiki/themes"),
          import("shiki/langs"),
        ]);
      const highlighter = await createHighlighterCore({
        themes: [bundledThemes["github-light"], bundledThemes["github-dark"]],
        langs: [],
        engine: createJavaScriptRegexEngine(),
      });
      const loaded = new Set<string>();
      const loading = new Map<string, Promise<boolean>>();
      return {
        async highlight(src: string, l: string, isDark: boolean): Promise<string | undefined> {
          if (!(l in bundledLanguages)) return undefined;
          if (!loaded.has(l)) {
            let p = loading.get(l);
            if (!p) {
              const loader = bundledLanguages[l as keyof typeof bundledLanguages];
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

export async function renderRichText(
  source: string,
  labels: { copy: string },
): Promise<RenderedRichText> {
  const nonce = randomNonce();
  const { markdown, math, mermaids } = extractMathAndMermaid(source, nonce);
  const mathHtml = await renderMathMap(math);

  const MarkedCtor = await getMarked();
  const codeBlocks: CodeBlockTask[] = [];
  let codeSeq = 0;

  const instance = new MarkedCtor({
    gfm: true,
    breaks: false,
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
        return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text || "")}"${tAttr} loading="lazy" />`;
      },
      code({ text, lang }) {
        const rawLang = (lang ?? "").trim();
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

  let html = (await instance.parse(markdown)) as string;
  for (const [id, rendered] of mathHtml) {
    html = html.replaceAll(id, () => rendered);
  }
  return { html, codeBlocks, mermaids };
}
