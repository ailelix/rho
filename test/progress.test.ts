import { test, expect } from "bun:test";
import { progressLine } from "../src/gateway/progress.ts";

test("uses the command as preview", () => {
  expect(progressLine(10, 200, "bash", { command: "ls -la /tmp" })).toBe("10/200: bash ls -la /tmp");
});

test("unlimited shows ∞ and long previews are cut to 80 chars with an ellipsis", () => {
  const line = progressLine(20, 0, "mcp__browser__navigate", { url: "https://example.com/" + "x".repeat(200) });
  expect(line.startsWith("20/∞: mcp__browser__navigate ")).toBe(true);
  expect(line.length).toBeLessThanOrEqual("20/∞: mcp__browser__navigate ".length + 80);
  expect(line.endsWith("…")).toBe(true);
});

test("main argument priority and fallback", () => {
  expect(progressLine(1, 5, "t", { text: "t", path: "/p" })).toBe("1/5: t /p");
  expect(progressLine(1, 5, "t", { query: "q", text: "t" })).toBe("1/5: t q");
  expect(progressLine(1, 5, "t", { a: 1 })).toBe('1/5: t {"a":1}');
});

test("newlines become spaces", () => {
  expect(progressLine(1, 5, "bash", { command: "a\nb\r\nc" })).toBe("1/5: bash a b c");
});
