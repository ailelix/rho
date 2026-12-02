export interface MathItem {
  id: string;
  display: boolean;
  tex: string;
}

export interface MermaidItem {
  id: string;
  code: string;
}

export interface ExtractedRichText {
  markdown: string;
  math: MathItem[];
  mermaids: MermaidItem[];
}

const LANG_ALIASES: Record<string, string> = {
  ts: "typescript",
  js: "javascript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  yml: "yaml",
  md: "markdown",
  "c++": "cpp",
  "c#": "csharp",
};

export function normalizeCodeLang(raw: string): string {
  const token = raw.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!token) return "";
  return LANG_ALIASES[token] ?? token;
}

export function isSafeHref(href: string): boolean {
  const s = href.trim();
  if (!s) return false;
  if (s.startsWith("#") || s.startsWith("/")) return !s.startsWith("//");
  const colon = s.indexOf(":");
  if (colon < 0) return true;
  const proto = s.slice(0, colon).toLowerCase();
  return proto === "http" || proto === "https" || proto === "mailto";
}

export function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** Scans a block-level `$$...$$` starting at offset 0 of `src`, allowing only whitespace after closing `$$`. */
export function scanBlockMath(src: string): { raw: string; tex: string } | undefined {
  const lead = /^[ \t]{0,3}\$\$/.exec(src);
  if (!lead) return undefined;
  let j = lead[0].length;
  const n = src.length;
  while (j < n - 1) {
    if (src[j] === "\\") {
      j += 2;
      continue;
    }
    if (src[j] === "$" && src[j + 1] === "$") {
      const tex = src.slice(lead[0].length, j).trim();
      if (!tex) return undefined;
      const tail = /^[ \t]*(?:\n+|$)/.exec(src.slice(j + 2));
      if (!tail) return undefined;
      return { raw: src.slice(0, j + 2 + tail[0].length), tex };
    }
    j++;
  }
  return undefined;
}

/** Scans an inline `$$...$$` or `$...$` starting at offset 0 of `src`, skipping currency and newlines/backticks. */
export function scanInlineMath(src: string): { raw: string; display: boolean; tex: string } | undefined {
  if (src[0] !== "$") return undefined;
  const n = src.length;
  if (src[1] === "$") {
    let j = 2;
    while (j < n - 1) {
      if (src[j] === "\\") {
        j += 2;
        continue;
      }
      if (src[j] === "$" && src[j + 1] === "$") {
        const tex = src.slice(2, j).trim();
        if (!tex) return undefined;
        return { raw: src.slice(0, j + 2), display: true, tex };
      }
      j++;
    }
    return undefined;
  }
  const next = src[1];
  if (!next || next === " " || next === "\t" || next === "\n" || next === "`") return undefined;
  let j = 1;
  while (j < n) {
    const c = src[j]!;
    if (c === "\\") {
      j += 2;
      continue;
    }
    if (c === "\n" || c === "`") return undefined;
    if (c === "$" && src[j + 1] !== "$") {
      const prev = src[j - 1];
      const after = src[j + 1];
      if (prev !== " " && prev !== "\t" && !(after && after >= "0" && after <= "9") && j > 1) {
        return { raw: src.slice(0, j + 1), display: false, tex: src.slice(1, j) };
      }
    }
    j++;
  }
  return undefined;
}

function makePlaceholder(prefix: string, kind: "MATH" | "MERMAID", index: number): string {
  return `RHO_${prefix}_${kind}_${index}_END`;
}

/**
 * Extracts `$$...$$`, `$...$`, and ```mermaid fences before Markdown parsing while strictly
 * skipping inline code spans, non-mermaid fenced code blocks, escaped `\$`, and currency values.
 */
export function extractMathAndMermaid(source: string, nonce = "0"): ExtractedRichText {
  const src = source.replace(/\r\n?/g, "\n");
  const math: MathItem[] = [];
  const mermaids: MermaidItem[] = [];
  const out: string[] = [];

  let i = 0;
  const n = src.length;

  const atLineStart = (idx: number) => idx === 0 || src[idx - 1] === "\n";

  while (i < n) {
    // Fenced code blocks at start of line (up to 3 leading spaces per CommonMark)
    if (atLineStart(i)) {
      let sp = i;
      while (sp < n && sp - i < 3 && src[sp] === " ") sp++;
      const ch = src[sp];
      if ((ch === "`" || ch === "~") && src.slice(sp, sp + 3) === ch.repeat(3)) {
        let fenceLen = 0;
        while (sp + fenceLen < n && src[sp + fenceLen] === ch) fenceLen++;
        const infoStart = sp + fenceLen;
        let lineEnd = src.indexOf("\n", infoStart);
        if (lineEnd < 0) lineEnd = n;
        const info = src.slice(infoStart, lineEnd);

        // Find matching closing fence
        let cur = lineEnd < n ? lineEnd + 1 : n;
        let closeStart = -1;
        let closeEnd = n;
        while (cur < n) {
          let nextNl = src.indexOf("\n", cur);
          if (nextNl < 0) nextNl = n;
          let lsp = cur;
          while (lsp < nextNl && lsp - cur < 3 && src[lsp] === " ") lsp++;
          let run = 0;
          while (lsp + run < nextNl && src[lsp + run] === ch) run++;
          if (run >= fenceLen && src.slice(lsp + run, nextNl).trim() === "") {
            closeStart = cur;
            closeEnd = nextNl;
            break;
          }
          cur = nextNl < n ? nextNl + 1 : n;
        }

        const blockEnd = closeStart >= 0 ? (closeEnd < n && src[closeEnd] === "\n" ? closeEnd + 1 : closeEnd) : n;
        if (normalizeCodeLang(info) === "mermaid" && closeStart >= 0) {
          const body = src.slice(lineEnd < n ? lineEnd + 1 : n, closeStart).replace(/\n$/, "");
          const id = makePlaceholder(nonce, "MERMAID", mermaids.length);
          mermaids.push({ id, code: body });
          out.push(`\n\n<div data-rho-mermaid="${id}"></div>\n\n`);
        } else {
          out.push(src.slice(i, blockEnd));
        }
        i = blockEnd;
        continue;
      }
    }

    // Inline code spans (`+ ... `+) per CommonMark exact backtick-length matching
    if (src[i] === "`") {
      let ticks = 0;
      while (i + ticks < n && src[i + ticks] === "`") ticks++;
      let scan = i + ticks;
      let matchEnd = -1;
      while (scan < n) {
        if (src[scan] === "`") {
          let run = 0;
          while (scan + run < n && src[scan + run] === "`") run++;
          if (run === ticks) {
            matchEnd = scan + run;
            break;
          }
          scan += run;
        } else {
          scan++;
        }
      }
      if (matchEnd >= 0) {
        out.push(src.slice(i, matchEnd));
        i = matchEnd;
      } else {
        out.push(src.slice(i, i + ticks));
        i += ticks;
      }
      continue;
    }

    // Escaped characters outside code (\$, \\, etc.)
    if (src[i] === "\\" && i + 1 < n) {
      out.push(src.slice(i, i + 2));
      i += 2;
      continue;
    }

    // Display math $$...$$
    if (src[i] === "$" && src[i + 1] === "$") {
      let close = -1;
      let j = i + 2;
      while (j < n - 1) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === "$" && src[j + 1] === "$") {
          close = j;
          break;
        }
        j++;
      }
      if (close >= 0) {
        const tex = src.slice(i + 2, close).trim();
        if (tex) {
          const id = makePlaceholder(nonce, "MATH", math.length);
          math.push({ id, display: true, tex });
          out.push(id);
          i = close + 2;
          continue;
        }
      }
    }

    // Inline math $...$
    if (src[i] === "$" && src[i + 1] !== "$") {
      const next = src[i + 1];
      if (next && next !== " " && next !== "\t" && next !== "\n") {
        let close = -1;
        let j = i + 1;
        while (j < n) {
          const c = src[j]!;
          if (c === "\\") {
            j += 2;
            continue;
          }
          if (c === "\n") break;
          if (c === "`") break;
          if (c === "$" && src[j + 1] !== "$") {
            const prev = src[j - 1];
            const after = src[j + 1];
            if (prev !== " " && prev !== "\t" && !(after && after >= "0" && after <= "9")) {
              close = j;
              break;
            }
          }
          j++;
        }
        if (close > i + 1) {
          const tex = src.slice(i + 1, close);
          const id = makePlaceholder(nonce, "MATH", math.length);
          math.push({ id, display: false, tex });
          out.push(id);
          i = close + 1;
          continue;
        }
      }
    }

    out.push(src[i]!);
    i++;
  }

  return { markdown: out.join(""), math, mermaids };
}
