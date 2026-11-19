import { test, expect } from "bun:test";
import { approvalExtension, clockExtension, compactRoleExtension } from "../src/engine/extensions.ts";
import { denialMessage } from "../src/approval/service.ts";
import { parseModelRef } from "../src/models/ref.ts";

type Handler = (event: any, ctx: any) => unknown;
function capture(factory: (pi: any) => unknown): Record<string, Handler> {
  const handlers: Record<string, Handler> = {};
  void factory({ on: (name: string, h: Handler) => { handlers[name] = h; } });
  return handlers;
}

test("clock extension sets the clock section", () => {
  const h = capture(clockExtension("Asia/Shanghai"));
  const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
  h.before_agent_start!(event, {});
  expect(event.systemPromptOptions.sections.clock).toStartWith("Today is");
  expect(event.systemPromptOptions.sections.clock).toContain("Asia/Shanghai");
});

const ref = parseModelRef("p/small");
const smallModel = { provider: "p", id: "small" };
const runtime = (found: unknown = smallModel) => ({ getModel: () => found }) as any;
const event = (aborted = false) => ({ preparation: {}, customInstructions: undefined, signal: { aborted } });
const ctx = (model: unknown, auth: unknown = { ok: true, apiKey: "k", headers: { a: "b", n: null } }) =>
  ({ model, modelRegistry: { getApiKeyAndHeaders: async () => auth } }) as any;

function silenced<T>(fn: () => Promise<T>): Promise<T> {
  const old = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  return fn().finally(() => { process.stderr.write = old; });
}

test("compact role: skips when the compact model is the session's model", async () => {
  let called = false;
  const h = capture(compactRoleExtension(runtime(), ref, (async () => { called = true; return {}; }) as any));
  expect(await h.session_before_compact!(event(), ctx({ provider: "p", id: "small" }))).toBeUndefined();
  expect(called).toBe(false);
});

test("compact role: skips when auth fails", async () => {
  let called = false;
  const h = capture(compactRoleExtension(runtime(), ref, (async () => { called = true; return {}; }) as any));
  expect(await h.session_before_compact!(event(), ctx({ provider: "p", id: "big" }, { ok: false, error: "x" }))).toBeUndefined();
  expect(called).toBe(false);
});

test("compact role: compacts with the role model and string-only headers", async () => {
  let args: any[] = [];
  const result = { summary: "s" };
  const h = capture(compactRoleExtension(runtime(), ref, (async (...a: any[]) => { args = a; return result; }) as any));
  const out = await h.session_before_compact!(event(), ctx({ provider: "p", id: "big" }));
  expect(out).toEqual({ compaction: result });
  expect(args[1]).toBe(smallModel);
  expect(args[2]).toBe("k");
  expect(args[3]).toEqual({ a: "b" });
});

test("compact role: falls back to default compaction when compact() throws", async () => {
  const h = capture(compactRoleExtension(runtime(), ref, (async () => { throw new Error("net"); }) as any));
  expect(await silenced(async () => h.session_before_compact!(event(), ctx({ provider: "p", id: "big" })))).toBeUndefined();
});

test("compact role: falls back when the model is unknown", async () => {
  const h = capture(compactRoleExtension(runtime(null), ref, (async () => ({})) as any));
  expect(await silenced(async () => h.session_before_compact!(event(), ctx({ provider: "p", id: "big" })))).toBeUndefined();
});

test("compact role: an aborted compaction is not logged as an error", async () => {
  const h = capture(compactRoleExtension(runtime(), ref, (async () => { throw new Error("aborted"); }) as any));
  let written = "";
  const old = process.stderr.write;
  process.stderr.write = ((s: string) => { written += s; return true; }) as typeof process.stderr.write;
  try {
    expect(await h.session_before_compact!(event(true), ctx({ provider: "p", id: "big" }))).toBeUndefined();
  } finally { process.stderr.write = old; }
  expect(written).toBe("");
});

function approvalHarness(check: (call: any, o: any) => Promise<any>) {
  const seen: { call: any; o: any }[] = [];
  const hook = { check: async (call: any, o: any) => { seen.push({ call, o }); return check(call, o); } };
  const handlers: Record<string, Handler> = {};
  void approvalExtension(hook as any)({
    on: (name: string, h: Handler) => { handlers[name] = h; },
    getAllTools: () => [
      { name: "mcp__gmail__send", annotations: { readOnlyHint: false }, namespace: { name: "mcp__gmail" } },
      { name: "bash" },
    ],
  } as any);
  const signal = new AbortController().signal;
  let aborted = 0;
  const actx = { sessionManager: { getSessionFile: () => "/s/a.jsonl" }, signal, abort: () => { aborted++; } };
  return { seen, handler: handlers.tool_call!, actx, signal, aborted: () => aborted };
}

test("approval: an allowed call returns undefined; the hook sees annotations and namespace", async () => {
  const h = approvalHarness(async () => ({ allow: true }));
  const out = await h.handler({ toolName: "mcp__gmail__send", toolCallId: "c", input: { to: "x" } }, h.actx);
  expect(out).toBeUndefined();
  expect(h.seen[0]!.call).toEqual({ tool: "mcp__gmail__send", input: { to: "x" }, annotations: { readOnlyHint: false }, namespace: "mcp__gmail" });
  expect(h.seen[0]!.o).toEqual({ sessionFile: "/s/a.jsonl", signal: h.signal });
});

test("approval: a denied call is blocked with the denial message", async () => {
  const h = approvalHarness(async () => ({ allow: false, why: "the owner denied it", endRun: false }));
  const out = await h.handler({ toolName: "bash", toolCallId: "c", input: {} }, h.actx);
  expect(out).toEqual({ block: true, reason: denialMessage("the owner denied it") });
  expect(h.aborted()).toBe(0);
});

test("approval: endRun aborts the run", async () => {
  const h = approvalHarness(async () => ({ allow: false, why: "the run was stopped", endRun: true }));
  const out = await h.handler({ toolName: "bash", toolCallId: "c", input: {} }, h.actx);
  expect(out).toEqual({ block: true, reason: denialMessage("the run was stopped") });
  expect(h.aborted()).toBe(1);
});

test("approval: a throwing hook blocks", async () => {
  const h = approvalHarness(async () => { throw new Error("boom"); });
  const out = (await h.handler({ toolName: "bash", toolCallId: "c", input: {} }, h.actx)) as any;
  expect(out.block).toBe(true);
  expect(out.reason).toContain("approval failed: boom");
});

test("approval: a nested call is checked the same way", async () => {
  const h = approvalHarness(async () => ({ allow: false, why: "the owner denied it", endRun: false }));
  const out = await h.handler({ toolName: "mcp__gmail__send", toolCallId: "c2", parentToolCallId: "t1", input: {} }, h.actx);
  expect(out).toEqual({ block: true, reason: denialMessage("the owner denied it") });
  expect(h.seen).toHaveLength(1);
  expect(h.seen[0]!.call.namespace).toBe("mcp__gmail");
});
