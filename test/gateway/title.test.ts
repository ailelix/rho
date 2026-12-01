import { describe, expect, test } from "bun:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "../../src/models/ref.ts";
import { RoleTitler, titleFrom } from "../../src/gateway/title.ts";

/** Just enough ModelRuntime for findModel: the catalog entry the titler looks up. */
const runtime = {
  getModel: () => ({ provider: "t", id: "m", name: "m", api: "x", input: ["text"] }),
  completeSimple: async () => fauxAssistantMessage("unused"),
} as unknown as ModelRuntime;

function titler(reply: () => Promise<AssistantMessage>, timeoutMs?: number) {
  return new RoleTitler(runtime, parseModelRef("t/m"), () => reply(), timeoutMs);
}

describe("titleFrom", () => {
  test("first non-empty line, Markdown stripped", () => {
    expect(titleFrom("Fixing the build\nmore")).toBe("Fixing the build");
    expect(titleFrom("\n\n   ")).toBeUndefined();
    expect(titleFrom("")).toBeUndefined();
    expect(titleFrom("**Bold** `code`")).toBe("Bold code");
    expect(titleFrom("## A heading")).toBe("A heading");
    expect(titleFrom("- a bullet")).toBe("a bullet");
    expect(titleFrom('"quoted"')).toBe("quoted");
    expect(titleFrom("Trailing period.")).toBe("Trailing period");
  });
  test("control characters never reach a title", () => {
    // OSC 52 (a clipboard write) and SGR 8 (hidden text), as a model could write them.
    const t = titleFrom("Fix \x1b]52;c;ZXZpbA==\x07the \x1b[8mbuild\x9b1m\x7f")!;
    expect(t).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(t).toContain("Fix");
    expect(t).toContain("build");
  });
  test("capped at 60 characters without splitting a surrogate pair", () => {
    expect(titleFrom("x".repeat(200))).toBe("x".repeat(60));
    const emoji = "😀".repeat(40);
    const t = titleFrom(emoji)!;
    expect(t.length).toBeLessThanOrEqual(60);
    expect(() => JSON.stringify(t)).not.toThrow();
    expect(t.length % 2).toBe(0);
  });
});

describe("RoleTitler", () => {
  test("uses the model's text", async () => {
    let seen = "";
    const t = new RoleTitler(runtime, parseModelRef("t/m"), async (_m, ctx) => {
      seen = JSON.stringify(ctx);
      return fauxAssistantMessage("Tidy the repo\nbecause");
    });
    expect(await t.title({ ownerText: "clean this up", reply: "done" })).toBe("Tidy the repo");
    expect(seen).toContain("clean this up");
    expect(seen).toContain("done");
  });
  test("a thrown error, an error stop reason, and a timeout all give undefined", async () => {
    expect(await titler(async () => { throw new Error("boom"); }).title({ ownerText: "a", reply: "b" })).toBeUndefined();
    expect(await titler(async () => fauxAssistantMessage("Chosen", { stopReason: "error", errorMessage: "no" })).title({ ownerText: "a", reply: "b" })).toBeUndefined();
    // The timeout races a call that never settles; the titler must give up on its own clock.
    const slow = titler(() => new Promise(() => {}), 10);
    expect(await slow.title({ ownerText: "a", reply: "b" })).toBeUndefined();
  });
  test("an empty answer is no title", async () => {
    expect(await titler(async () => fauxAssistantMessage("   ")).title({ ownerText: "a", reply: "b" })).toBeUndefined();
  });
  test("records usage with role title and sessionId", async () => {
    const recorded: unknown[] = [];
    const t = new RoleTitler(
      runtime,
      parseModelRef("t/m"),
      async () => fauxAssistantMessage("Tidy repo"),
      20_000,
      (ev) => recorded.push(ev),
    );
    expect(await t.title({ ownerText: "clean", reply: "done" }, undefined, { sessionId: "sess-t" })).toBe("Tidy repo");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ provider: "faux", model: "faux-1", source: "title", role: "title", sessionId: "sess-t" });
  });
});
