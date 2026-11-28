import { describe, expect, test } from "bun:test";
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
