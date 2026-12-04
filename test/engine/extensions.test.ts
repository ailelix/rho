import { describe, test, expect } from "bun:test";
import { approvalExtension, clockExtension, compactionParts, compactRoleExtension, goalExtension, liveSubagentsExtension, mcpHintExtension, planExtension, subagentExtension } from "../../src/engine/extensions.ts";
import type { PlanStep } from "../../src/store/db.ts";
import { denialMessage } from "../../src/approval/service.ts";
import { parseModelRef } from "../../src/models/ref.ts";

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

test("goal extension sets goal section only when active and supports unlimited budget", () => {
  let current: { text: string; round: number; maxRounds: number } | undefined;
  const h = capture(goalExtension(() => current));

  const ev1 = { systemPromptOptions: { sections: {} as Record<string, string> } };
  h.before_agent_start!(ev1, {});
  expect(ev1.systemPromptOptions.sections.goal).toBeUndefined();

  current = { text: "fix all failing tests", round: 2, maxRounds: 20 };
  const ev2 = { systemPromptOptions: { sections: {} as Record<string, string> } };
  h.before_agent_start!(ev2, {});
  expect(ev2.systemPromptOptions.sections.goal).toContain("Pinned goal (round 2/20): fix all failing tests");

  current = { text: "keep monitoring", round: 3, maxRounds: 0 };
  const ev3 = { systemPromptOptions: { sections: {} as Record<string, string> } };
  h.before_agent_start!(ev3, {});
  expect(ev3.systemPromptOptions.sections.goal).toContain("Pinned goal (round 3): keep monitoring");
});

const ref = parseModelRef("p/small");
const smallModel = { provider: "p", id: "small" };
const runtime = (found: unknown = smallModel) => ({ getModel: () => found }) as any;
const event = (aborted = false, preparation: any = { messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: false }) =>
  ({ preparation, customInstructions: undefined, signal: { aborted } });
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

test("compact role: compacts with the role model, string-only headers, and reports usage via onCompact", async () => {
  let args: any[] = [];
  const usage = { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 70, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const result = { summary: "s", usage };
  const reported: unknown[] = [];
  const h = capture(compactRoleExtension(
    runtime(),
    ref,
    (async (...a: any[]) => { args = a; return result; }) as any,
    (m, r) => reported.push({ m, r }),
  ));
  const out = await h.session_before_compact!(event(), ctx({ provider: "p", id: "big" }));
  expect(out).toEqual({ compaction: result });
  expect(args[1]).toBe(smallModel);
  expect(args[2]).toBe("k");
  expect(args[3]).toEqual({ a: "b" });
  expect(reported).toEqual([{ m: smallModel, r: result }]);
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

describe("planExtension", () => {
  const event = () => ({ systemPromptOptions: { sections: {} as Record<string, string> } });

  test("sets the plan section when there is one, in checkbox form", () => {
    const h = capture(planExtension(() => [{ text: "look", status: "done" }, { text: "write", status: "in_progress" }, { text: "send", status: "pending" }]));
    const e = event();
    h.before_agent_start!(e, {});
    expect(e.systemPromptOptions.sections.plan).toBe(
      "The current plan for this work:\n- [x] look\n- [~] write\n- [ ] send\nKeep it current with update_plan.",
    );
  });

  test("no plan, or an empty one, sets no section; the plan rides compactions by being read per build", () => {
    let steps: PlanStep[] | undefined = [{ text: "a", status: "pending" }];
    const h = capture(planExtension(() => steps));
    const e1 = event();
    h.before_agent_start!(e1, {});
    expect(e1.systemPromptOptions.sections.plan).toContain("- [ ] a");
    steps = undefined;
    const e2 = event();
    h.before_agent_start!(e2, {});
    expect(e2.systemPromptOptions.sections.plan).toBeUndefined();
    // Read per build: a store change between builds is what makes it survive a compaction.
    steps = [{ text: "b", status: "done" }];
    const e3 = event();
    h.before_agent_start!(e3, {});
    expect(e3.systemPromptOptions.sections.plan).toContain("- [x] b");
  });
});

describe("subagentExtension", () => {
  test("sets the subagent section", () => {
    const h = capture(subagentExtension());
    const e = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.before_agent_start!(e, {});
    expect(e.systemPromptOptions.sections.subagent).toContain("Your final message is your report to the parent agent");
  });
});

describe("mcpHintExtension", () => {
  test("adds the hint only when servers are configured", () => {
    const run = (on: boolean) => {
      const h = capture(mcpHintExtension(() => on));
      const e = { systemPromptOptions: { sections: {} as Record<string, string> } };
      h.before_agent_start!(e, {});
      return e.systemPromptOptions.sections.mcphint;
    };
    expect(run(true)).toContain("don't inspect .env, mcp.json");
    expect(run(false)).toBeUndefined();
  });
});

describe("liveSubagentsExtension", () => {
  test("injects subagents section only when live subagents exist", () => {
    let items: { short: string; running: boolean; task: string }[] = [];
    const h = capture(liveSubagentsExtension(() => items));
    const e1 = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.before_agent_start!(e1, {});
    expect(e1.systemPromptOptions.sections.subagents).toBeUndefined();

    items = [
      { short: "abcd", running: true, task: "scan logs" },
      { short: "efgh", running: false, task: "check config" },
    ];
    const e2 = { systemPromptOptions: { sections: {} as Record<string, string> } };
    h.before_agent_start!(e2, {});
    expect(e2.systemPromptOptions.sections.subagents).toContain("abcd [running]: scan logs");
    expect(e2.systemPromptOptions.sections.subagents).toContain("efgh [idle]: check config");
  });
});

describe("compaction parts", () => {
  // A message's size is its text length, so a test reads its token counts off the fixtures.
  const m = (n: number, tag = "") => ({ role: "user", content: tag + "x".repeat(n - tag.length) }) as any;
  const est = (x: any) => (x.content as string).length;
  const fileOps = { read: new Set(["a"]), written: new Set<string>(), edited: new Set<string>() };
  const prep = (history: any[], prefix: any[] = []) => ({
    firstKeptEntryId: "k", messagesToSummarize: history, turnPrefixMessages: prefix, isSplitTurn: prefix.length > 0,
    tokensBefore: 500, previousSummary: "old", fileOps, settings: {},
  }) as any;

  test("one request when the history and the turn prefix fit", () => {
    expect(compactionParts(prep([m(30), m(40)], [m(90)]), 100, est)).toBeUndefined();
  });

  test("an oversized history is summarized in chunks; only the last part keeps the prefix and file operations", () => {
    const h = [m(50, "a"), m(30, "b"), m(40, "c"), m(70, "d")];
    const parts = compactionParts(prep(h, [m(60, "p")]), 100, est)!;
    // History chunks hold at most 80 (the rest of the 100 is for the running summary).
    expect(parts.map((p) => p.messagesToSummarize.map((x: any) => x.content[0]))).toEqual([["a", "b"], ["c"], ["d"]]);
    expect(parts.slice(0, -1).every((p) => p.turnPrefixMessages.length === 0 && !p.isSplitTurn && p.fileOps.read.size === 0)).toBe(true);
    const last = parts.at(-1)!;
    expect(last.turnPrefixMessages.map((x: any) => x.content[0])).toEqual(["p"]);
    expect(last.isSplitTurn).toBe(true);
    expect(last.fileOps).toBe(fileOps);
    expect(last.firstKeptEntryId).toBe("k");
  });

  test("a turn prefix too big for one request gives its older messages to the history", () => {
    const parts = compactionParts(prep([m(10, "h")], [m(60, "p"), m(50, "q"), m(40, "r")]), 100, est)!;
    // The newest prefix messages that fit 100 (q and r) stay the prefix; p joins the history.
    expect(parts.map((p) => p.messagesToSummarize.map((x: any) => x.content[0]))).toEqual([["h", "p"]]);
    expect(parts.at(-1)!.turnPrefixMessages.map((x: any) => x.content[0])).toEqual(["q", "r"]);
  });

  test("the role model summarizes part after part, each on the summary so far", async () => {
    const seen: { prev: string; n: number }[] = [];
    let i = 0;
    const reported: unknown[] = [];
    const big = { provider: "p", id: "small", contextWindow: 200 };
    const h = capture(compactRoleExtension(
      runtime(big),
      ref,
      (async (p: any) => { seen.push({ prev: p.previousSummary, n: p.messagesToSummarize.length }); return { summary: `s${++i}`, firstKeptEntryId: p.firstKeptEntryId }; }) as any,
      (_m, r) => reported.push(r),
    ));
    // Window 200 → 100 per request, 80 of it history; pi estimates 4 characters a token, so each 400-character
    // message (100 tokens) is a chunk of its own.
    const preparation = { firstKeptEntryId: "k", messagesToSummarize: [m(400), m(400), m(400), m(400)], turnPrefixMessages: [], isSplitTurn: false, previousSummary: "old", fileOps, tokensBefore: 9 };
    // Even with the compact model as the session's own: pi's single request would not fit.
    const out = await silenced(async () => h.session_before_compact!(event(false, preparation), ctx({ provider: "p", id: "small" })));
    expect(seen).toEqual([{ prev: "old", n: 1 }, { prev: "s1", n: 1 }, { prev: "s2", n: 1 }, { prev: "s3", n: 1 }]);
    expect(out).toEqual({ compaction: { summary: "s4", firstKeptEntryId: "k" } });
    expect(reported).toHaveLength(4);
  });
});

test("approval: an allowed write's undo id is completed by its tool result, and a failure drops it", async () => {
  const done: [string, boolean][] = [];
  const handlers: Record<string, Handler> = {};
  let n = 0;
  void approvalExtension({
    check: async () => ({ allow: true, undoId: `u${++n}` }),
    after: (id, ok) => { done.push([id, ok]); },
  })({
    on: (name: string, h: Handler) => { handlers[name] = h; },
    getAllTools: () => [],
  } as any);
  const ctx = { sessionManager: { getSessionFile: () => "/s/a.jsonl" }, signal: new AbortController().signal, abort() {} };
  const call = (toolCallId: string) => handlers.tool_call!({ toolName: "write", toolCallId, input: { path: "/x" } }, ctx);
  expect(await call("c1")).toBeUndefined();
  expect(await call("c2")).toBeUndefined();
  handlers.tool_result!({ toolCallId: "c2", isError: true }, {});
  handlers.tool_result!({ toolCallId: "unknown", isError: false }, {});
  handlers.tool_result!({ toolCallId: "c1", isError: false }, {});
  expect(done).toEqual([["u2", false], ["u1", true]]);
});

test("approval: an owner-away skip carries its own message", async () => {
  const h = approvalHarness(async () => ({ allow: false, why: "the owner is away; the step was skipped", endRun: false, message: "OWNER AWAY" }));
  expect(await h.handler({ toolName: "bash", toolCallId: "c", input: {} }, h.actx)).toEqual({ block: true, reason: "OWNER AWAY" });
});
