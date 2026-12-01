import { describe, expect, test } from "bun:test";
import { planReply } from "../../../src/platforms/shared/split.ts";

const fences = (s: string) => (s.match(/^```/gm) ?? []).length;

describe("planReply", () => {
  test("short text is one message", () => {
    const r = planReply("hello");
    expect(r.messages).toEqual(["hello"]);
    expect(r.file).toBeUndefined();
  });
  test("4 lines of 1900 chars give 4 messages and no file", () => {
    const text = Array.from({ length: 4 }, () => "a".repeat(1900)).join("\n");
    const r = planReply(text);
    expect(r.messages).toHaveLength(4);
    expect(r.file).toBeUndefined();
    for (const m of r.messages) expect(m.length).toBeLessThanOrEqual(2000);
  });
  test("5 lines of 1900 chars give the first chunk plus reply.md", () => {
    const text = Array.from({ length: 5 }, () => "a".repeat(1900)).join("\n");
    const r = planReply(text);
    expect(r.messages).toHaveLength(1);
    expect(r.messages[0]!.endsWith("\n…(full reply attached)")).toBe(true);
    expect(r.messages[0]!.length).toBeLessThanOrEqual(2000);
    expect(r.file).toEqual({ name: "reply.md", content: text });
  });
  test("custom limit and maxMessages options are respected", () => {
    const text = Array.from({ length: 3 }, () => "b".repeat(80)).join("\n");
    const r = planReply(text, { limit: 100, maxMessages: 2 });
    expect(r.messages).toHaveLength(1);
    expect(r.file).toEqual({ name: "reply.md", content: text });
  });
  test("a cut code block keeps fences balanced and reopens with the opening line", () => {
    const text = "```ts\n" + Array.from({ length: 60 }, (_, i) => `const x${i} = ${"1".repeat(50)};`).join("\n") + "\n```";
    const r = planReply(text);
    expect(r.messages.length).toBeGreaterThan(1);
    for (const m of r.messages) {
      expect(fences(m) % 2).toBe(0);
      expect(m.length).toBeLessThanOrEqual(2000);
    }
    expect(r.messages[1]!.startsWith("```ts\n")).toBe(true);
  });
  test("a 5000-char CJK line is hard-split and joins back", () => {
    const text = "字".repeat(5000);
    const r = planReply(text);
    expect(r.messages.length).toBe(3);
    for (const m of r.messages) expect(m.length).toBeLessThanOrEqual(2000);
    expect(r.messages.join("")).toBe(text);
  });
});
