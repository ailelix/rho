import { marked, type Token, type Tokens } from "marked";

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeHtmlAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, "&quot;");
}

/**
 * Whether a link target may become a clickable link: http(s) and mailto only. Anything else (`javascript:`,
 * `file:`, a relative path) is shown as text, so a reply can never carry a link a platform would refuse or run.
 */
export function isSafeHref(href: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(href.trim());
}

/**
 * A plain-text list (Telegram, Slack): each item behind its marker, and every further line of an item (a nested
 * list, a second paragraph) indented under it, so nesting survives.
 */
export function textList(items: readonly string[], ordered: boolean, start: number): string {
  return items.map((item, i) => {
    const marker = ordered ? `${start + i}.` : "•";
    const [first = "", ...rest] = item.split("\n");
    return [`${marker} ${first}`, ...rest.map((line) => (line ? `    ${line}` : line))].join("\n");
  }).join("\n");
}

export interface MarkdownRenderer {
  text(raw: string): string;
  paragraph(content: string): string;
  heading(level: number, content: string): string;
  strong(content: string): string;
  em(content: string): string;
  del?(content: string): string;
  codespan(code: string): string;
  code(code: string, lang?: string): string;
  link(href: string, label: string): string;
  list(items: string[], ordered: boolean, start: number): string;
  blockquote(content: string): string;
  br?(): string;
  hr?(): string;
  image?(href: string, alt: string): string;
  /** Separator joined between top-level blocks (default `"\n\n"`). */
  blockJoin?: string;
}

function renderInline(tokens: readonly Token[] | undefined, r: MarkdownRenderer): string {
  if (!tokens?.length) return "";
  let out = "";
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const t = token as Tokens.Text;
        out += t.tokens ? renderInline(t.tokens, r) : r.text(t.text);
        break;
      }
      case "escape": {
        const t = token as Tokens.Escape;
        out += r.text(t.text);
        break;
      }
      case "strong": {
        const t = token as Tokens.Strong;
        out += r.strong(renderInline(t.tokens, r));
        break;
      }
      case "em": {
        const t = token as Tokens.Em;
        out += r.em(renderInline(t.tokens, r));
        break;
      }
      case "del": {
        const t = token as Tokens.Del;
        const inner = renderInline(t.tokens, r);
        out += r.del ? r.del(inner) : r.text(t.raw);
        break;
      }
      case "codespan": {
        const t = token as Tokens.Codespan;
        out += r.codespan(t.text);
        break;
      }
      case "link": {
        const t = token as Tokens.Link;
        const label = t.tokens?.length ? renderInline(t.tokens, r) : r.text(t.text);
        if (isSafeHref(t.href)) out += r.link(t.href, label);
        else out += t.text === t.href ? r.text(t.href) : `${label}${r.text(` (${t.href})`)}`;
        break;
      }
      case "image": {
        const t = token as Tokens.Image;
        if (!isSafeHref(t.href)) out += r.text(t.text ? `${t.text} (${t.href})` : t.href);
        else out += r.image ? r.image(t.href, t.text) : r.link(t.href, r.text(t.text || t.href));
        break;
      }
      case "br": {
        out += r.br ? r.br() : "\n";
        break;
      }
      case "html": {
        out += r.text(token.raw);
        break;
      }
      default: {
        out += r.text(token.raw ?? "");
        break;
      }
    }
  }
  return out;
}

function renderListItem(item: Tokens.ListItem, r: MarkdownRenderer): string {
  const parts: string[] = [];
  for (const t of item.tokens) {
    if (t.type === "space") continue;
    if (t.type === "text") {
      const txt = t as Tokens.Text;
      parts.push(txt.tokens ? renderInline(txt.tokens, r) : r.text(txt.text));
    } else if (t.type === "paragraph") {
      parts.push(renderInline((t as Tokens.Paragraph).tokens, r));
    } else {
      const rendered = renderBlock(t, r);
      if (rendered) parts.push(rendered);
    }
  }
  const prefix = item.task ? (item.checked ? "[x] " : "[ ] ") : "";
  return prefix + parts.join("\n");
}

function renderBlock(token: Token, r: MarkdownRenderer): string | null {
  switch (token.type) {
    case "space":
      return null;
    case "paragraph": {
      const t = token as Tokens.Paragraph;
      return r.paragraph(renderInline(t.tokens, r));
    }
    case "heading": {
      const t = token as Tokens.Heading;
      return r.heading(t.depth, renderInline(t.tokens, r));
    }
    case "code": {
      const t = token as Tokens.Code;
      return r.code(t.text, t.lang?.trim() || undefined);
    }
    case "blockquote": {
      const t = token as Tokens.Blockquote;
      return r.blockquote(renderBlocks(t.tokens, r));
    }
    case "list": {
      const t = token as Tokens.List;
      const items = t.items.map((item) => renderListItem(item, r));
      const start = typeof t.start === "number" ? t.start : 1;
      return r.list(items, t.ordered, start);
    }
    case "hr":
      return r.hr ? r.hr() : r.text("---");
    case "html":
      return r.text(token.raw.trimEnd());
    default:
      return r.text((token.raw ?? "").trimEnd());
  }
}

function renderBlocks(tokens: readonly Token[], r: MarkdownRenderer): string {
  const out: string[] = [];
  for (const token of tokens) {
    const rendered = renderBlock(token, r);
    if (rendered !== null && rendered !== "") out.push(rendered);
  }
  return out.join(r.blockJoin ?? "\n\n");
}

/** Parses markdown once with `marked.lexer` and renders blocks + inlines through a platform renderer. */
export function renderMarkdown(markdown: string, renderer: MarkdownRenderer): string {
  if (!markdown) return "";
  const tokens = marked.lexer(markdown);
  return renderBlocks(tokens, renderer);
}
