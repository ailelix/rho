import { describe, expect, test } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "../../src/models/ref.ts";
import { RoleReflector, shouldReflect, SHORT_REPLY } from "../../src/reflect/reflect.ts";
import { buildView } from "../../src/reflect/view.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const runtime = {
  getModel: () => ({ provider: "r", id: "m", name: "m", api: "x", input: ["text"] }),
  completeSimple: async () => fauxAssistantMessage("OK"),
} as unknown as ModelRuntime;

const view = buildView({ ownerText: "q", reply: "a", items: [], turns: 1, maxChars: 8000 });
const reflector = (reply: () => Promise<ReturnType<typeof fauxAssistantMessage>>, timeoutMs = 20_000) =>
  new RoleReflector(runtime, parseModelRef("r/m"), () => reply(), timeoutMs, quiet);

describe("shouldReflect", () => {
  test("a short reply with no tool calls is skipped", () => {
    expect(shouldReflect({ reply: "Done.", toolCalls: 0, failed: false, stopped: false })).toBe(false);
  });
  test("a long reply or any tool call is worth reviewing", () => {
    expect(shouldReflect({ reply: "x".repeat(SHORT_REPLY + 1), toolCalls: 0, failed: false, stopped: false })).toBe(true);
    expect(shouldReflect({ reply: "Done.", toolCalls: 1, failed: false, stopped: false })).toBe(true);
  });
  test("a failed or stopped run is never reviewed", () => {
    expect(shouldReflect({ reply: "x".repeat(1000), toolCalls: 5, failed: true, stopped: false })).toBe(false);
    expect(shouldReflect({ reply: "x".repeat(1000), toolCalls: 5, failed: false, stopped: true })).toBe(false);
  });
});

describe("RoleReflector", () => {
  test("returns the parsed verdict", async () => {
    expect(await reflector(async () => fauxAssistantMessage("CONCERN: the file was not written")).review(view))
      .toEqual({ kind: "concern", note: "the file was not written" });
  });

  test("an error, a timeout and an error stop reason all give OK", async () => {
    expect(await reflector(async () => { throw new Error("boom"); }).review(view)).toEqual({ kind: "ok" });
    expect(await reflector(async () => fauxAssistantMessage("CONCERN: x", { stopReason: "error" })).review(view)).toEqual({ kind: "ok" });
    const slow = reflector(() => new Promise(() => {}) as never, 5);
    expect(await slow.review(view)).toEqual({ kind: "ok" });
  });

  test("the system prompt says the owner's phrasing is a request, not a reason to be false", () => {
    expect(RoleReflector.SYSTEM_PROMPT).toContain("never a reason for the reply to say something false");
  });

  test("the system prompt names the four words and forbids rewriting", () => {
    const p = RoleReflector.SYSTEM_PROMPT;
    for (const w of ["OK", "ASIDE", "CONCERN", "BLOCKER"]) expect(p).toContain(w);
    expect(p).toContain("Do not rewrite the reply");
  });

  test("the reviewer sees the run's request, tools and reply", async () => {
    let seen = "";
    const r = new RoleReflector(runtime, parseModelRef("r/m"), async (_m, ctx) => {
      seen = JSON.stringify(ctx);
      return fauxAssistantMessage("OK");
    });
    await r.review(buildView({ ownerText: "list files", reply: "they are here", turns: 1, maxChars: 8000, items: [{ tool: "bash", args: { command: "ls" }, result: "a.txt" }] }));
    expect(seen).toContain("list files");
    expect(seen).toContain("they are here");
    expect(seen).toContain("a.txt");
  });

  test("records usage with role reflect and sessionId", async () => {
    const recorded: unknown[] = [];
    const r = new RoleReflector(
      runtime,
      parseModelRef("r/m"),
      async () => fauxAssistantMessage("OK"),
      20_000,
      quiet,
      (ev) => recorded.push(ev),
    );
    await r.review(view, undefined, { sessionId: "sess-r" });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ provider: "faux", model: "faux-1", source: "reflect", role: "reflect", sessionId: "sess-r" });
  });

  test("abort signal stops review immediately without logging a warning", async () => {
    const warnings: string[] = [];
    const logs = { debug() {}, info() {}, warn: (m: string) => { warnings.push(m); }, error() {}, setLevel() {} };
    const r = new RoleReflector(runtime, parseModelRef("r/m"), () => new Promise(() => {}) as never, 20_000, logs);
    const ac = new AbortController();
    const pending = r.review(view, ac.signal);
    ac.abort();
    expect(await pending).toEqual({ kind: "ok" });
    expect(warnings).toEqual([]);
  });
});
