import { escapeHtml, escapeHtmlAttr, renderMarkdown, textList, type MarkdownRenderer } from "../shared/markdown.ts";
import { TelegramApiError } from "./api.ts";

const telegramRenderer: MarkdownRenderer = {
  text: (s) => escapeHtml(s),
  paragraph: (c) => c,
  heading: (_level, c) => `<b>${c}</b>`,
  strong: (c) => `<b>${c}</b>`,
  em: (c) => `<i>${c}</i>`,
  del: (c) => `<s>${c}</s>`,
  codespan: (c) => `<code>${escapeHtml(c)}</code>`,
  code: (c, lang) => {
    const cleanLang = lang?.replace(/[^A-Za-z0-9_+-]/g, "");
    return cleanLang
      ? `<pre><code class="language-${escapeHtmlAttr(cleanLang)}">${escapeHtml(c)}</code></pre>`
      : `<pre>${escapeHtml(c)}</pre>`;
  },
  link: (href, label) => `<a href="${escapeHtmlAttr(href)}">${label}</a>`,
  list: textList,
  blockquote: (c) => `<blockquote>${c}</blockquote>`,
  br: () => "\n",
  hr: () => "───",
  blockJoin: "\n\n",
};

/** Converts markdown to Telegram's HTML subset (`b`, `i`, `s`, `code`, `pre`, `a`, `blockquote`). */
export function markdownToTelegramHtml(markdown: string): string {
  return renderMarkdown(markdown, telegramRenderer);
}

/** True when Telegram rejected a message due to HTML entity parsing. */
export function isParseEntitiesError(e: unknown): boolean {
  return e instanceof TelegramApiError && /can't parse entities|parse entities/i.test(e.description);
}
