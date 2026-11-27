import { describe, expect, test } from "bun:test";
import { buildView, viewPrompt, type RunItem } from "../../src/reflect/view.ts";

const item = (i: number, size = 20): RunItem => ({ tool: "bash", args: { command: `ls ${i}` }, result: "x".repeat(size) });

describe("buildView", () => {
  test("a small run fits whole", () => {
    const v = buildView({ ownerText: "list the files", reply: "here they are", items: [item(1), item(2)], turns: 2, maxChars: 8000 });
    expect(v.dropped).toBe(0);
    expect(v.tools).toHaveLength(2);
    expect(v.ownerText).toBe("list the files");
    expect(v.reply).toBe("here they are");
  });

  test("the oldest entries are dropped first", () => {
    const items = Array.from({ length: 20 }, (_, i) => item(i, 500));
    const v = buildView({ ownerText: "q", reply: "a", items, turns: 20, maxChars: 2000 });
    expect(v.dropped).toBeGreaterThan(0);
    // What survives is the tail of the run.
    expect(v.tools.at(-1)!.args).toContain("ls 19");
    expect(v.tools[0]!.args).toContain(`ls ${20 - v.tools.length}`);
  });

  test("the request and the reply are kept, cut only as a last resort", () => {
    const v = buildView({ ownerText: "o".repeat(50_000), reply: "r".repeat(50_000), items: [], turns: 0, maxChars: 2000 });
    expect(v.cut).toBe(true);
    expect(v.ownerText.length).toBeGreaterThan(0);
    expect(v.reply.length).toBeGreaterThan(0);
    expect(v.ownerText.length + v.reply.length).toBeLessThanOrEqual(2100);
  });

  test("a withheld tool keeps its arguments but not its result", () => {
    const v = buildView({
      ownerText: "q", reply: "a", turns: 1, maxChars: 8000, withheld: ["read"],
      items: [{ tool: "read", args: { path: "/x/secret" }, result: "SECRET TEXT" }],
    });
    expect(v.tools[0]!.args).toContain("/x/secret");
    expect(v.tools[0]!.result).toBe("[result withheld]");
  });

  test("a budget at or below the fixed parts does not make the view bigger", () => {
    // `cut(s, 0)` was `slice(0, -1)`, which kept the whole string: a 10 KB run with max_chars 200 produced a
    // 7691-character prompt. The floor keeps the view small.
    const v = buildView({ ownerText: "o".repeat(5000), reply: "r".repeat(5000), items: [item(1, 50)], turns: 1, maxChars: 200 });
    expect(viewPrompt(v).length).toBeLessThan(3000);
    expect(v.ownerText.length).toBeGreaterThan(0);
    expect(v.reply.length).toBeGreaterThan(0);
    expect(v.cut).toBe(true);
  });

  test("a result that is not a string is stringified, not thrown on", () => {
    const v = buildView({ ownerText: "q", reply: "a", turns: 1, maxChars: 8000, items: [{ tool: "read", args: {}, result: 42 as never }] });
    expect(v.tools[0]!.result).toBe("42");
  });

  test("arguments over 200 and results over 800 are cut", () => {
    const v = buildView({ ownerText: "q", reply: "a", turns: 1, maxChars: 8000, items: [{ tool: "bash", args: { command: "c".repeat(500) }, result: "r".repeat(2000) }] });
    expect(v.tools[0]!.args.length).toBeLessThanOrEqual(200);
    expect(v.tools[0]!.result!.length).toBeLessThanOrEqual(800);
  });
});

describe("viewPrompt", () => {
  test("names each section and the dropped count", () => {
    const v = buildView({ ownerText: "the request", reply: "the reply", items: Array.from({ length: 20 }, (_, i) => item(i, 500)), turns: 20, maxChars: 1500 });
    const p = viewPrompt(v);
    expect(p).toContain("What the owner asked:");
    expect(p).toContain("the request");
    expect(p).toContain("What the agent is about to say:");
    expect(p).toContain("the reply");
    expect(p).toContain("left out to fit");
  });

  test("no tool calls is said plainly", () => {
    const v = buildView({ ownerText: "q", reply: "a", items: [], turns: 1, maxChars: 8000 });
    expect(viewPrompt(v)).toContain("(no tool calls)");
  });
});
