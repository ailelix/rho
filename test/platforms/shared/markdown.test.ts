import { describe, expect, test } from "bun:test";
import { escapeHtml, isSafeHref, renderMarkdown, textList, type MarkdownRenderer } from "../../../src/platforms/shared/markdown.ts";

const testRenderer: MarkdownRenderer = {
  text: (s) => escapeHtml(s),
  paragraph: (c) => `<p>${c}</p>`,
  heading: (lvl, c) => `<h${lvl}>${c}</h${lvl}>`,
  strong: (c) => `<b>${c}</b>`,
  em: (c) => `<i>${c}</i>`,
  del: (c) => `<s>${c}</s>`,
  codespan: (c) => `<code>${escapeHtml(c)}</code>`,
  code: (c, lang) => `<pre${lang ? ` lang="${escapeHtml(lang)}"` : ""}>${escapeHtml(c)}</pre>`,
  link: (href, label) => `<a href="${escapeHtml(href)}">${label}</a>`,
  list: (items, ordered, start) =>
    items.map((it, i) => `${ordered ? `${start + i}.` : "•"} ${it}`).join("\n"),
  blockquote: (c) => `<blockquote>${c}</blockquote>`,
};

describe("renderMarkdown", () => {
  test("renders headings, inline formatting, links, code blocks, lists and blockquotes", () => {
    const md = [
      "# Title & More",
      "",
      "Hello **bold** _em_ ~~old~~ `a < b` [site](https://ex.com?a=1&b=2).",
      "",
      "```ts",
      "const x = a < b && c > d;",
      "```",
      "",
      "- one",
      "- **two**",
      "",
      "> quoted",
    ].join("\n");
    const out = renderMarkdown(md, testRenderer);
    expect(out).toContain("<h1>Title &amp; More</h1>");
    expect(out).toContain("<p>Hello <b>bold</b> <i>em</i> <s>old</s> <code>a &lt; b</code> <a href=\"https://ex.com?a=1&amp;b=2\">site</a>.</p>");
    expect(out).toContain('<pre lang="ts">const x = a &lt; b &amp;&amp; c &gt; d;</pre>');
    expect(out).toContain("• one\n• <b>two</b>");
    expect(out).toContain("<blockquote><p>quoted</p></blockquote>");
  });

  test("escapes raw HTML instead of passing it through unescaped", () => {
    expect(renderMarkdown("<script>alert(1)</script>", testRenderer)).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });

  test("only http(s) and mailto targets become links; anything else is shown as text", () => {
    expect(isSafeHref("https://a.b")).toBe(true);
    expect(isSafeHref("mailto:o@a.b")).toBe(true);
    for (const bad of ["javascript:alert(1)", "file:///etc/passwd", "./rel", "data:text/html,x"]) expect(isSafeHref(bad)).toBe(false);
    expect(renderMarkdown("[x](javascript:alert(1)) and [ok](https://a.b)", testRenderer))
      .toBe('<p>x (javascript:alert(1)) and <a href="https://a.b">ok</a></p>');
    expect(renderMarkdown("![pic](file:///etc/passwd)", testRenderer)).toBe("<p>pic (file:///etc/passwd)</p>");
  });
});

describe("textList", () => {
  test("indents every further line of an item, so nested lists keep their nesting", () => {
    expect(textList(["one", "two\n• nested\n• also"], false, 1)).toBe("• one\n• two\n    • nested\n    • also");
    expect(textList(["a", "b"], true, 3)).toBe("3. a\n4. b");
  });
});
