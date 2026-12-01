import { describe, expect, test } from "bun:test";
import { TelegramApiError } from "../../../src/platforms/telegram/api.ts";
import { isParseEntitiesError, markdownToTelegramHtml } from "../../../src/platforms/telegram/format.ts";

describe("markdownToTelegramHtml", () => {
  test("converts headings, bold, italic, strikethrough, inline code, links, lists, blockquotes and code blocks", () => {
    const md = [
      "## Summary",
      "",
      "Use **bold**, _italic_, ~~old~~, `a < b & c`, and [docs](https://example.com?a=1&b=2).",
      "",
      "```ts",
      "const ok = x < 10 && y > 0;",
      "```",
      "",
      "- first",
      "- **second**",
      "",
      "1. alpha",
      "2. beta",
      "",
      "> note here",
    ].join("\n");

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Summary</b>");
    expect(html).toContain('Use <b>bold</b>, <i>italic</i>, <s>old</s>, <code>a &lt; b &amp; c</code>, and <a href="https://example.com?a=1&amp;b=2">docs</a>.');
    expect(html).toContain('<pre><code class="language-ts">const ok = x &lt; 10 &amp;&amp; y &gt; 0;</code></pre>');
    expect(html).toContain("• first\n• <b>second</b>");
    expect(html).toContain("1. alpha\n2. beta");
    expect(html).toContain("<blockquote>note here</blockquote>");
  });

  test("escapes raw HTML tags safely", () => {
    expect(markdownToTelegramHtml("hello <script>x</script>")).toBe("hello &lt;script&gt;x&lt;/script&gt;");
  });

  test("isParseEntitiesError detects Telegram entity parse rejections", () => {
    expect(isParseEntitiesError(new TelegramApiError("sendMessage", "Bad Request: can't parse entities: Can't find end", 400))).toBe(true);
    expect(isParseEntitiesError(new TelegramApiError("sendMessage", "Forbidden: bot was blocked", 403))).toBe(false);
  });

  test("nested lists keep their indentation, and an unsafe link is plain text", () => {
    expect(markdownToTelegramHtml("- one\n- two\n  - nested")).toBe("• one\n• two\n    • nested");
    expect(markdownToTelegramHtml("[x](javascript:alert(1))")).toBe("x (javascript:alert(1))");
  });
});
