import { escapeHtml, escapeHtmlAttr, renderMarkdown, type MarkdownRenderer } from "../shared/markdown.ts";

const matrixRenderer: MarkdownRenderer = {
  text: (s) => escapeHtml(s),
  paragraph: (c) => `<p>${c}</p>`,
  heading: (level, c) => {
    const h = Math.min(6, Math.max(1, level));
    return `<h${h}>${c}</h${h}>`;
  },
  strong: (c) => `<strong>${c}</strong>`,
  em: (c) => `<em>${c}</em>`,
  del: (c) => `<del>${c}</del>`,
  codespan: (c) => `<code>${escapeHtml(c)}</code>`,
  code: (c, lang) => {
    const cleanLang = lang?.replace(/[^A-Za-z0-9_+-]/g, "");
    return cleanLang
      ? `<pre><code class="language-${escapeHtmlAttr(cleanLang)}">${escapeHtml(c)}</code></pre>`
      : `<pre><code>${escapeHtml(c)}</code></pre>`;
  },
  link: (href, label) => `<a href="${escapeHtmlAttr(href)}">${label}</a>`,
  list: (items, ordered, start) => {
    const tag = ordered ? "ol" : "ul";
    const startAttr = ordered && start !== 1 ? ` start="${start}"` : "";
    return `<${tag}${startAttr}>${items.map((it) => `<li>${it}</li>`).join("")}</${tag}>`;
  },
  blockquote: (c) => `<blockquote>${c}</blockquote>`,
  br: () => "<br />",
  hr: () => "<hr />",
  blockJoin: "\n",
};

/** Converts markdown into Matrix's `org.matrix.custom.html` `formatted_body`. */
export function markdownToMatrixHtml(markdown: string): string {
  return renderMarkdown(markdown, matrixRenderer);
}
