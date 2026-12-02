import { describe, expect, test } from "bun:test";
import { externalHost, renderRichText } from "../../web/src/lib/markdown.ts";
import {
  extractMathAndMermaid,
  isSafeHref,
  normalizeCodeLang,
} from "../../web/src/lib/rich-text-rules.ts";

describe("rich-text rules", () => {
  test("extracts inline and block math outside code spans and fences", () => {
    const src = [
      "Equation $E = mc^2$ and $$\\sum_{i=1}^n i$$.",
      "Escaped \\$not math\\$ stays literal.",
      "Inline code `$not_math$` stays code.",
      "Prices $5 and $10 stay literal.",
      "```ts",
      "const x = `$a$` + '$$b$$';",
      "```",
    ].join("\n");

    const out = extractMathAndMermaid(src, "TEST");
    expect(out.math.map((m) => ({ display: m.display, tex: m.tex }))).toEqual([
      { display: false, tex: "E = mc^2" },
      { display: true, tex: "\\sum_{i=1}^n i" },
    ]);
    expect(out.markdown).toContain("`$not_math$`");
    expect(out.markdown).toContain("Prices $5 and $10 stay literal.");
    expect(out.markdown).toContain("const x = `$a$` + '$$b$$';");
  });

  test("handles multi-backtick inline code spans per CommonMark without premature match", () => {
    const src = "Code ``a `inside` $x^2$ b`` and math $y^2$.";
    const out = extractMathAndMermaid(src, "MULTI");
    expect(out.math.map((m) => m.tex)).toEqual(["y^2"]);
    expect(out.markdown).toContain("``a `inside` $x^2$ b``");
  });

  test("extracts multi-line $$ block math and mermaid fences", () => {
    const src = [
      "$$",
      "a^2 + b^2 = c^2",
      "$$",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "```ts",
      "const m = '```mermaid';",
      "```",
    ].join("\n");

    const out = extractMathAndMermaid(src, "TOK");
    expect(out.math).toHaveLength(1);
    expect(out.math[0]).toMatchObject({ display: true, tex: "a^2 + b^2 = c^2" });
    expect(out.mermaids).toHaveLength(1);
    expect(out.mermaids[0]?.code).toBe("graph TD\n  A --> B");
    expect(out.markdown).toContain("const m = '```mermaid';");
  });

  test("validates safe URLs and normalizes code fence languages", () => {
    expect(isSafeHref("https://example.com/a?b=1")).toBe(true);
    expect(isSafeHref("http://localhost:8080/x")).toBe(true);
    expect(isSafeHref("mailto:user@example.com")).toBe(true);
    expect(isSafeHref("/api/files/123")).toBe(true);
    expect(isSafeHref("#section")).toBe(true);
    expect(isSafeHref("javascript:alert(1)")).toBe(false);
    expect(isSafeHref("data:text/html,<script>")).toBe(false);

    expect(normalizeCodeLang("ts")).toBe("typescript");
    expect(normalizeCodeLang("js")).toBe("javascript");
    expect(normalizeCodeLang("py")).toBe("python");
    expect(normalizeCodeLang("sh")).toBe("bash");
    expect(normalizeCodeLang("TSX")).toBe("tsx");
    expect(normalizeCodeLang("")).toBe("");
  });
});

describe("renderRichText", () => {
  test("an image on another site becomes a click-to-load button; a same-origin image renders", async () => {
    const res = await renderRichText(
      "![x](https://attacker.example/p.png?d=secret) ![y](/api/files/abc) ![z](/\\evil.example/q.png)",
      { copy: "Copy", loadImage: (host) => `Load from ${host}` },
    );
    expect(res.html).not.toContain('<img src="https://attacker.example');
    expect(res.html).toContain('<button type="button" class="rho-ext-img" data-rho-img="https://attacker.example/p.png?d=secret" data-rho-alt="x">Load from attacker.example</button>');
    expect(res.html).toContain('<img src="/api/files/abc" alt="y" loading="lazy" />');
    // "/\\host" is a protocol-relative URL to the browser, so it is another site too.
    expect(res.html).toContain("Load from evil.example");
  });

  test("externalHost tells same-origin paths from other sites", () => {
    expect(externalHost("/api/files/1")).toBeUndefined();
    expect(externalHost("img/a.png")).toBeUndefined();
    expect(externalHost("https://a.example/x.png")).toBe("a.example");
    expect(externalHost("//b.example/x.png")).toBe("b.example");
    expect(externalHost("\\\\c.example/x.png")).toBe("c.example");
  });

  test("renders mermaid fences as unescaped slot divs and preserves diagram code", async () => {
    const res = await renderRichText([
      "Before",
      "",
      "```mermaid",
      "graph TD",
      "  A --> B",
      "```",
      "",
      "After",
    ].join("\n"), { copy: "Copy" });

    expect(res.mermaids).toHaveLength(1);
    expect(res.mermaids[0]!.code).toBe("graph TD\n  A --> B");
    const slotId = res.mermaids[0]!.id;
    expect(res.html).toContain(`<div data-rho-mermaid="${slotId}"></div>`);
    expect(res.html).not.toContain(`&lt;div data-rho-mermaid="${slotId}"`);
  });

  test("renders KaTeX in text positions while keeping math literal in attributes, URLs, and code", async () => {
    const res = await renderRichText([
      "Equation $x^2$ and [label $y^2$](https://example.com/$z$ \"title $w$\")",
      "",
      "![alt $a$](https://example.com/img.png \"imgtitle $b$\")",
      "",
      "Inline code `$code$` and $5 price.",
      "",
      "$$",
      "a^2 + b^2 = c^2",
      "$$",
      "",
      "```ts",
      "const s = '$fence$' + '$$block$$';",
      "```",
    ].join("\n"), { copy: "Copy" });

    // Text positions get KaTeX output
    expect(res.html).toContain('class="katex"');
    expect(res.html).toContain("katex-display");
    // Link label renders KaTeX while href and title keep literal math
    expect(res.html).toContain('href="https://example.com/$z$"');
    expect(res.html).toContain('title="title $w$"');
    expect(res.html).not.toMatch(/title="[^"]*katex/);
    // Image alt and title keep literal math
    expect(res.html).toContain('alt="alt $a$"');
    expect(res.html).toContain('title="imgtitle $b$"');
    // Code spans, prices, and fences stay literal
    expect(res.html).toContain("<code>$code$</code>");
    expect(res.html).toContain("$5 price.");
    expect(res.html).toContain("$fence$");
  });
});
