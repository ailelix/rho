import { test, expect } from "bun:test";
import { detailLine, progressLine } from "../../src/gateway/progress.ts";

test("uses the command as preview", () => {
  expect(progressLine(10, 200, "bash", { command: "ls -la /tmp" })).toBe("10/200: 💻 bash ls -la /tmp");
});

test("unlimited shows ∞; a long preview is kept for the platform to cut, up to a 500-char safety cap", () => {
  const mid = progressLine(20, 0, "mcp__browser__navigate", { url: "https://example.com/" + "x".repeat(200) });
  expect(mid).toBe("20/∞: 🔌 mcp__browser__navigate https://example.com/" + "x".repeat(200));
  const line = progressLine(20, 0, "mcp__browser__navigate", { url: "https://example.com/" + "x".repeat(1000) });
  expect(line.startsWith("20/∞: 🔌 mcp__browser__navigate ")).toBe(true);
  expect(line.length).toBe("20/∞: 🔌 mcp__browser__navigate ".length + 500);
  expect(line.endsWith("…")).toBe(true);
});

test("main argument priority and fallback", () => {
  expect(progressLine(1, 5, "t", { text: "t", path: "/p" })).toBe("1/5: 🔧 t /p");
  expect(progressLine(1, 5, "t", { query: "q", text: "t" })).toBe("1/5: 🔧 t q");
  expect(progressLine(1, 5, "t", { a: 1 })).toBe('1/5: 🔧 t {"a":1}');
});

test("newlines become spaces", () => {
  expect(progressLine(1, 5, "bash", { command: "a\nb\r\nc" })).toBe("1/5: 💻 bash a b c");
});

test("a plan heads the line: step position, cut to 40, then the turns", () => {
  expect(progressLine(10, 200, "bash", { command: "ls" }, { at: 3, of: 7, step: "write the report" })).toBe("3/7 write the report · 10/200: 💻 bash ls");
});

test("a plan step over 40 characters is cut; newlines and control characters are stripped", () => {
  const line = progressLine(1, 5, "t", {}, { at: 1, of: 2, step: "x".repeat(50) });
  expect(line.startsWith("1/2 x")).toBe(true);
  expect(line).toContain("… · ");
  expect(progressLine(1, 5, "t", {}, { at: 1, of: 1, step: "a\nb\u0007" })).toBe("1/1 a b · 1/5: 🔧 t {}");
});

test("no plan leaves the line unchanged", () => {
  expect(progressLine(10, 200, "bash", { command: "ls" }, undefined)).toBe("10/200: 💻 bash ls");
});

test("detailLine formats succeeded calls with <= 500 char preview and optional subagent prefix", () => {
  expect(detailLine("bash", { command: "bun test" })).toBe("💻 bash: bun test");
  expect(detailLine("read", { path: "src/index.ts" }, "a3f9")).toBe("a3f9 📖 read: src/index.ts");
  const long = detailLine("web_fetch", { url: "https://example.com/" + "x".repeat(600) });
  expect(long.startsWith("🌐 web_fetch: ")).toBe(true);
  expect(long.length).toBe("🌐 web_fetch: ".length + 500);
  expect(long.endsWith("…")).toBe(true);
  expect(detailLine("bash", { command: "a\nb\u0007" })).toBe("💻 bash: a b");
  expect(detailLine("ba\rsh\u202e", { command: "x\ry\u0085\u2028\u2066z" }, "a1\u202e")).toBe("a1 🔧 ba sh: x yz");
});

test("a call's one string argument shows bare, so no JSON quote or brace runs into a linked URL", () => {
  expect(detailLine("stage", { source: "https://github.com/o/gitea-mcp" }, "e2e9")).toBe("e2e9 📦 stage: https://github.com/o/gitea-mcp");
  expect(detailLine("install", { request: "mattpocock/skills" })).toBe("📦 install: mattpocock/skills");
  expect(detailLine("anything", { name: "x", limit: 3 })).toBe("🔧 anything: x");
  expect(detailLine("update_plan", { steps: [{ text: "a" }] })).toBe('📋 update_plan: {"steps":[{"text":"a"}]}');
});
