import { describe, expect, test } from "bun:test";
import type { Place } from "../../src/gateway/platform.ts";
import { Router, type OpenRequest, type RouterOptions } from "../../src/gateway/router.ts";
import { openDb, SessionStore } from "../../src/store/db.ts";
import { subagentSendTool, subagentTool } from "../../src/engine/subagent.ts";
import { FakeAgent, recorder } from "../fakes.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import { RuleFile } from "../../src/approval/rules.ts";
import { Approvals } from "../../src/approval/service.ts";
import { join } from "node:path";
import { GrantStore } from "../../src/store/db.ts";
import type { Recorder } from "../fakes.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const runs = { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default" as "default" | "detailed", cleanupProgress: false, busyInput: "steer" as const, autoResume: true };
const sessions = { idleDisposeMinutes: 30, compactAt: 0.7 };
const primary = { provider: "p", model: "a" };
const smol = { provider: "p", model: "sm" };
const roles = new Map([
  ["default", { primary, fallback: [] }],
  ["smol", { primary: smol, fallback: [] }],
]);

function setup(over: { runs?: Partial<typeof runs>; opts?: Partial<RouterOptions> } = {}) {
  const store = new SessionStore(openDb(":memory:"));
  const parents: FakeAgent[] = [];
  const subagents: FakeAgent[] = [];
  const subRequests: OpenRequest[] = [];
  const router = new Router({
    store,
    open: async () => parents.shift() ?? new FakeAgent(),
    openSubagent: async (r) => { subRequests.push(r); return subagents.shift() ?? new FakeAgent(); },
    outgoingFor: () => recorder(),
    defaultRole: { primary, fallback: [] },
    roles,
    runs: { ...runs, ...over.runs },
    sessions,
    commands: new CommandRegistry(),
    now: () => 1_000_000,
    log: quiet,
    ...over.opts,
  });
  return { router, store, subRequests };
}

/** A parent SessionState the way run() would have left it: attached here, sink pointed at out. */
interface RouterInternals { o: Record<string, unknown>; sessions: Map<string, unknown> }
type ParentState = Parameters<Router["runSubagent"]>[0];

function stateOf(s: unknown): ParentState {
  return s as ParentState;
}

function setState(s: object, patch: { abortRequested?: boolean; stopRequested?: boolean }): void {
  Object.assign(s, patch);
}

function internals(router: Router): RouterInternals {
  return router as unknown as RouterInternals;
}

/** Runs one message so a session exists and its state settles, then returns that state. */
async function parentIn(router: Router, store: SessionStore) {
  const out = recorder();
  await router.message(place, out, "hello");
  const sid = store.attached("discord:c1")!.id;
  for (let i = 0; i < 200 && !internals(router).sessions.has(sid); i++) {
    await new Promise((r) => setTimeout(r, 1));
  }
  const state = internals(router).sessions.get(sid)!;
  return { state, out, sid };
}

describe("the subagent tool", () => {
  test("runs the task on the named role and returns its reply", async () => {
    const { router, store } = setup();
    const runs2: string[] = [];
    const tool = subagentTool({
      run: async (task, role) => { runs2.push(`${task}:${role}`); return "the report"; },
      roleChoices: () => [{ name: "smol", model: "p/sm" }],
    });
    const r = await tool.execute("id", { task: "summarise", role: "smol" }, undefined, undefined, undefined as never);
    expect(r.content.map((p) => ("text" in p ? p.text : "")).join("")).toBe("the report");
    expect(runs2).toEqual(["summarise:smol"]);
  });

  test("cwd is passed only for acp roles", async () => {
    let got: string | undefined;
    const tool = subagentTool({
      run: async (_task, _role, _background, cwd) => { got = cwd; return "ok"; },
      roleChoices: () => [{ name: "acp:kiro", model: "ACP agent (kiro-cli acp)" }],
    });
    expect((await tool.execute("id", { task: "t", role: "acp:kiro", cwd: "project" }, undefined, undefined, undefined as never)).isError).toBeUndefined();
    expect(got).toBe("project");
    const rejected = await tool.execute("id", { task: "t", role: "smol", cwd: "project" }, undefined, undefined, undefined as never);
    expect(rejected.isError).toBe(true);
    expect(rejected.content.map((p) => ("text" in p ? p.text : "")).join("")).toContain("only supported for acp: subagents");
  });

  test("the role defaults to smol; the description lists the roles", () => {
    const runs2: string[] = [];
    const tool = subagentTool({
      run: async (task, role) => { runs2.push(`${task}:${role}`); return "x"; },
      roleChoices: () => [{ name: "smol", model: "p/sm" }, { name: "default", model: "p/a" }],
    });
    expect(tool.description).toContain("smol (p/sm)");
    expect(tool.description).toContain("default (p/a)");
    void tool.execute("id", { task: "t" }, undefined, undefined, undefined as never);
    expect(runs2).toEqual(["t:smol"]);
  });
});

describe("Router.runSubagent", () => {
  test("runs the task through the run loop on the role and returns the rendered reply", async () => {
    const { router, store, subRequests } = setup();
    const { state } = await parentIn(router, store);
    const sub = new FakeAgent();
    sub.replyWith("sub reply");
    // runSubagent pulls from openSubagent, not open: hand it over through the router's own wiring.
    const opened: FakeAgent[] = [];
    (internals(router).o as { openSubagent: (r: OpenRequest) => Promise<FakeAgent> }).openSubagent =
      async (r) => { opened.push(sub); subRequests.push(r); return sub; };
    const reply = await router.runSubagent(stateOf(state), "do it", "smol");
    expect(reply).toContain("sub reply");
    expect(sub.prompts).toEqual(["do it"]);
    expect(subRequests[0]!.persist).toBe(false);
    expect(subRequests[0]!.approvalKey).not.toBe(stateOf(state).id);
  });

  test("runSubagent passes the install option to its opener (the tool set itself is checked in agent.test.ts)", async () => {
    const { router, store } = setup();
    const { state } = await parentIn(router, store);
    const got: unknown[] = [];
    (internals(router).o as { openSubagent: unknown }).openSubagent =
      async (_r: OpenRequest, _p: unknown, o: unknown) => { got.push(o); return new FakeAgent(); };
    await router.runSubagent(stateOf(state), "install", "default", { install: { stagingDir: "/stage" } });
    expect(got).toEqual([{ install: { stagingDir: "/stage" } }]);
    await router.runSubagent(stateOf(state), "plain", "default");
    expect(got[1]).toBeUndefined();
  });

  test("install leaves no session state behind", async () => {
    const { router, store } = setup();
    const before = internals(router).sessions.size;
    const ids = store.ids().length;
    await router.runSubagentAt(place, recorder(), "install", "default", { install: { stagingDir: "/stage" } });
    expect(internals(router).sessions.size).toBe(before);
    expect(store.ids().length).toBe(ids);
  });

  test("an unknown role is refused", async () => {
    const { router, store } = setup();
    const { state } = await parentIn(router, store);
    await expect(router.runSubagent(stateOf(state), "t", "nope")).rejects.toThrow('No role "nope".');
  });

  test("the subagent's session is never stored", async () => {
    const { router, store } = setup();
    const { state } = await parentIn(router, store);
    const before = store.ids().length;
    await router.runSubagent(stateOf(state), "t", "smol");
    expect(store.ids().length).toBe(before);
  });

  test("limits apply from the subagent's own start", async () => {
    const { router, store } = setup({ runs: { maxTurns: 2 } });
    const { state } = await parentIn(router, store);
    const sub = new FakeAgent();
    sub.turns(50, "bash", { command: "ls" }, "partial");
    (internals(router).o as { openSubagent: () => Promise<FakeAgent> }).openSubagent = async () => sub;
    const reply = await router.runSubagent(stateOf(state), "t", "smol");
    expect(reply).toBe("partial\n\n⏹️ Stopped: reached 2 turns.");
    expect(sub.aborted).toBe(1);
  });
});

/**
 * A Router with a real Approvals in ask mode. The parent's agent runs one subagent from inside its own run, the way
 * the subagent tool does; the subagent makes `calls` gated bash calls through the approval hook it was opened with.
 */
function withApprovals(o: { calls?: number; preGrants?: string[] } = {}) {
  const store = new SessionStore(openDb(":memory:"));
  const approvals = new Approvals({
    config: { mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
    ruleFile: new RuleFile(join(import.meta.dir, ".never-written", "rules.toml"), quiet),
    grants: new GrantStore(openDb(":memory:")),
    decider: { decide: async () => { throw new Error("ask mode never asks the decider"); } },
    workspace: "/ws", home: "/home/o", protectedFiles: [], rhoPid: 4242,
    installPaths: { agentDir: "/home/o/agent" },
    after: () => () => {},
    log: quiet,
  });
  const outs = new Map<string, Recorder>();
  const outFor = (key: string) => { let r = outs.get(key); if (!r) { r = recorder(); outs.set(key, r); } return r; };
  const ran: string[] = [];
  const denied: string[] = [];
  const sub = { agent: undefined as FakeAgent | undefined, hold: undefined as ReturnType<FakeAgent["hold"]> | undefined, parent: undefined as FakeAgent | undefined, reply: "" };
  let router!: Router;
  const gated = async (key: string, n: number) => {
    for (let i = 0; i < n; i++) {
      const r = await approvals.check(key, { tool: "bash", input: { command: `rm -rf build${i}` } }, { sessionFile: "/s/a.jsonl" });
      if (r.allow) ran.push(`build${i}`); else denied.push(r.why);
    }
  };
  router = new Router({
    store, approvals,
    open: async (r) => {
      const a = new FakeAgent();
      a.script(async (self) => {
        sub.reply = await router.runSubagent(router.sessionState(r.sessionId), "t", "smol");
        self.emit({ role: "assistant", content: [{ type: "text", text: "parent done" }], stopReason: "stop" });
      });
      sub.parent = a;
      return a;
    },
    openSubagent: async (r) => {
      const a = new FakeAgent();
      if (o.calls === 0) { sub.hold = a.hold(); } else a.script(async (self) => { await gated(r.approvalKey, o.calls ?? 1); self.emit({ role: "assistant", content: [{ type: "text", text: "sub done" }], stopReason: "stop" }); });
      sub.agent = a;
      return a;
    },
    outgoingFor: outFor,
    defaultRole: { primary, fallback: [] },
    roles, runs, sessions, commands: new CommandRegistry(), now: () => 1_000_000, log: quiet,
  });
  return { router, store, approvals, outFor, ran, denied, sub };
}

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(cond()).toBe(true);
}

describe("a subagent follows its parent", () => {
  test("a subagent's gated call prompts where the parent's prompts go, labelled with the subagent", async () => {
    const h = withApprovals();
    const out = h.outFor("discord:c1");
    await h.router.message(place, out, "go");
    await waitFor(() => out.approvals.length === 1);
    const parentShort = h.store.attached("discord:c1")!.id.slice(0, 4);
    expect(out.approvals[0]!.tool).toBe("bash");
    expect(out.approvals[0]!.attached).toBe(true);
    expect(out.approvals[0]!.session!.short).not.toBe(parentShort);
    expect(await h.router.answerApproval(out.approvals[0]!.id, "once")).toBe(true);
    await h.router.whenIdle(place);
    expect(h.ran).toEqual(["build0"]);
    expect(h.sub.reply).toContain("sub done");
  });

  test("after /new mid-subagent, the subagent's prompt moves with the parent's place (redirect too)", async () => {
    const h = withApprovals({ calls: 2 });
    const out = h.outFor("discord:c1");
    await h.router.message(place, out, "go");
    await waitFor(() => out.approvals.length === 1);
    const pid = h.store.attached("discord:c1")!.id;
    await h.router.offload(place, out);
    // The second prompt follows the parent, now detached: headed, not attached.
    await h.router.answerApproval(out.approvals[0]!.id, "once");
    await waitFor(() => out.approvals.length === 2);
    expect(out.approvals[1]!.attached).toBe(false);
    // Redirect the parent to another place: the shown prompt moves there.
    const other: Place = { platform: "discord", key: "c2", title: "other" };
    const there = h.outFor("discord:c2");
    expect(await h.router.redirect(other, pid)).toContain("will report here");
    expect(there.approvals).toHaveLength(1);
    expect(there.approvals[0]!.attached).toBe(false);
    expect(out.settled.at(-1)).toContain("Moved to other");
    await h.router.answerApproval(there.approvals[0]!.id, "once");
    await waitFor(() => h.ran.length === 2);
  });

  test("a bare /approval answers a running subagent's prompt", async () => {
    const h = withApprovals();
    const out = h.outFor("discord:c1");
    await h.router.message(place, out, "go");
    await waitFor(() => out.approvals.length === 1);
    expect(await h.router.approve(place, "once")).toBeUndefined();
    await h.router.whenIdle(place);
    expect(h.ran).toEqual(["build0"]);
  });

  test("/deny <subagent short> resolves", async () => {
    const h = withApprovals();
    const out = h.outFor("discord:c1");
    await h.router.message(place, out, "go");
    await waitFor(() => out.approvals.length === 1);
    expect(await h.router.deny(place, out.approvals[0]!.session!.short)).toBeUndefined();
    await h.router.whenIdle(place);
    expect(h.ran).toEqual([]);
    expect(h.denied).toEqual(["the user denied it"]);
  });

  test("a cron parent's subagent is unattended and gets the parent's pre-grants", async () => {
    const h = withApprovals();
    const reply = await h.router.unattended(place, "cron work", ["Bash(rm -rf*)"], { primary, fallback: [] });
    expect(reply).toContain("parent done");
    expect(h.ran).toEqual(["build0"]);
    expect(h.outFor("discord:c1").approvals).toEqual([]);
  });

  test("a subagent's turns never touch the parent's progress line", async () => {
    const h = withApprovals();
    const out = h.outFor("discord:c1");
    let sub: FakeAgent | undefined;
    (h.router as unknown as { o: { openSubagent: () => Promise<FakeAgent> } }).o.openSubagent = async () => { sub = new FakeAgent(); sub.turns(25, "bash", { command: "ls" }); return sub; };
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(sub).toBeDefined();
    expect(out.progressLines).toEqual([]);
    expect(out.typings).toBe(1);
  });

  test("a stop on the parent aborts the subagent", async () => {
    const h = withApprovals({ calls: 0 });
    const out = h.outFor("discord:c1");
    await h.router.message(place, out, "go");
    await waitFor(() => h.sub.agent !== undefined && h.sub.agent.isStreaming);
    expect(await h.router.stop(place)).toBe("Stopped.");
    await waitFor(() => h.sub.agent!.aborted > 0);
    await h.router.whenIdle(place);
    expect(h.sub.agent!.aborted).toBeGreaterThan(0);
  });

  test("shutdown posts nothing for the parent or its subagent", async () => {
    const h = withApprovals({ calls: 0 });
    const out = h.outFor("discord:c1");
    await h.router.message(place, out, "go");
    await waitFor(() => h.sub.agent !== undefined && h.sub.agent.isStreaming);
    await h.router.shutdown();
    expect(out.replies.filter((r) => r.includes("restarting") || r.includes("interrupted"))).toEqual([]);
  });
});

describe("a command's subagent shows it is alive", () => {
  /** A router whose subagent is held; the place's status is read through the recorder's pushes too. */
  function held() {
    const sub = new FakeAgent();
    const gate = sub.hold();
    const pushed: unknown[] = [];
    const out = recorder();
    out.status = (v: unknown) => { pushed.push(v); };
    const h = setup({ opts: { openSubagent: async () => sub, outgoingFor: () => out } });
    return { ...h, sub, gate, out, pushed };
  }

  test("typing starts with the run, for the default progress mode too", async () => {
    const { router, out, gate, sub } = held();
    const run = router.runSubagentAt(place, out, "install", "default");
    await waitFor(() => sub.isStreaming);
    expect(out.typings).toBeGreaterThan(0);
    gate.release("ok");
    await run;
  });

  test("the typing timer is cleared when the run ends, fails or is stopped", async () => {
    const started: unknown[] = [];
    const cleared: unknown[] = [];
    const { setInterval: si, clearInterval: ci } = globalThis;
    globalThis.setInterval = ((...a: Parameters<typeof si>) => { const t = si(...a); started.push(t); return t; }) as typeof si;
    globalThis.clearInterval = ((t: Parameters<typeof ci>[0]) => { cleared.push(t); return ci(t); }) as typeof ci;
    try {
      const a = held();
      const ra = a.router.runSubagentAt(place, a.out, "t", "default");
      await waitFor(() => a.sub.isStreaming);
      a.gate.release("ok");
      await ra;

      const b = held();
      (internals(b.router).o as { openSubagent: unknown }).openSubagent = async () => { throw new Error("boom"); };
      await expect(b.router.runSubagentAt(place, b.out, "t", "default")).rejects.toThrow("boom");

      const c = held();
      const ac = new AbortController();
      const rc = c.router.runSubagentAt(place, c.out, "t", "default", { signal: ac.signal });
      await waitFor(() => c.sub.isStreaming);
      ac.abort();
      await rc;
    } finally {
      globalThis.setInterval = si;
      globalThis.clearInterval = ci;
    }
    for (const t of started) expect(cleared).toContain(t);
  });

  test("/status lists the running command subagent, and nothing stays behind", async () => {
    const { router, out, gate, sub, pushed } = held();
    const before = { s: internals(router).sessions.size, c: (internals(router) as unknown as { commandRuns: Set<unknown> }).commandRuns.size };
    const run = router.runSubagentAt(place, out, "install", "default");
    await waitFor(() => sub.isStreaming);
    const report = await router.statusReport(place);
    expect(report).toMatch(/Subagents: 1 running \([0-9a-f]+: turn \d+, \d+s\)/);
    expect(router.status("discord:c1")).toMatchObject({ running: true, subagents: 1 });
    // Another place sees none of it.
    expect(await router.statusReport({ platform: "discord", key: "other", title: "o" })).toContain("Subagents: none");
    gate.release("ok");
    await run;
    expect(await router.statusReport(place)).toContain("Subagents: none");
    expect(router.status("discord:c1").subagents).toBeUndefined();
    expect(pushed.length).toBeGreaterThanOrEqual(2);
    expect(internals(router).sessions.size).toBe(before.s);
    expect((internals(router) as unknown as { commandRuns: Set<unknown> }).commandRuns.size).toBe(before.c);
  });

  test("repeated installs do not grow the maps", async () => {
    const { router } = setup();
    const out = recorder();
    for (let i = 0; i < 3; i++) await router.runSubagentAt(place, out, "t", "default");
    const r = internals(router) as unknown as { commandRuns: Set<unknown>; sessions: Map<unknown, unknown> };
    expect(r.commandRuns.size).toBe(0);
    expect(r.sessions.size).toBe(0);
  });
});

describe("v4 Plan 2: resumable, background subagents and subagent_send", () => {
  test("foreground subagent stays resumable until parent idle disposal; subagent_send continues with full context", async () => {
    let clock = 1_000_000;
    let subOpens = 0;
    const sub = new FakeAgent();
    sub.replyWith("question: which env?");
    sub.replyWith("done using prod");
    const { router, store } = setup({
      opts: {
        now: () => clock,
        openSubagent: async () => { subOpens++; return sub; },
      },
    });
    const { state } = await parentIn(router, store);
    const parent = stateOf(state);
    const out1 = await router.spawnSubagent(parent, "deploy", "smol");
    expect(out1).toContain("question: which env?");
    const m = /^\[subagent ([0-9a-f]+)\]/.exec(out1);
    expect(m).not.toBeNull();
    const short = m![1]!;

    // /status and status() count running subagents only (not idle/resumable ones).
    expect(router.status("discord:c1").subagents).toBeUndefined();
    expect(await router.statusReport(place)).toContain("Subagents: none");
    expect(router.subagentInfos(parent.id)).toEqual([{ short, running: false, task: "deploy" }]);

    // Continuing with subagent_send reuses the same agent/context.
    const out2 = await router.sendToSubagent(parent, short, "use prod");
    expect(out2).toBe(`[subagent ${short}]\ndone using prod`);
    expect(subOpens).toBe(1);
    expect(sub.prompts).toEqual(["deploy", "use prod"]);

    // Parent idle disposal disposes kept subagents too.
    clock += 31 * 60_000;
    await router.sweepIdle();
    expect(sub.disposed).toBe(true);
    expect(router.subagentInfos(parent.id)).toEqual([]);
    await expect(router.sendToSubagent(parent, short, "more")).rejects.toThrow("No subagent");
  });

  test("background subagent returns short id at once, wakes idle parent with non-owner context, and blocks idle disposal while running", async () => {
    let clock = 1_000_000;
    const sub = new FakeAgent();
    const hold = sub.hold();
    const parent = new FakeAgent();
    parent.replyWith("working on other stuff");
    parent.replyWith("subagent finished: summary");
    const out = recorder();
    const begun: { id: string; ownerMessages?: string[]; nonOwnerContext?: string[]; delegatedMessages?: string[] }[] = [];
    const approvals = {
      beginRun: (id: string, info: { ownerMessages?: string[]; nonOwnerContext?: string[]; delegatedMessages?: string[] }) => { begun.push({ id, ...info }); },
      noteOwnerMessage: () => {},
      endRun: () => {},
      pending: () => false,
      answer: async () => "nothing" as const,
      answerById: async () => false,
      clearSession: () => {},
      move: async () => false,
      confirm: async () => false,
    };
    const { router, store } = setup({
      opts: {
        now: () => clock,
        approvals,
        open: async () => parent,
        openSubagent: async () => sub,
        outgoingFor: () => out,
      },
    });
    await router.message(place, out, "start");
    await router.whenIdle(place);
    const pid = store.attached("discord:c1")!.id;
    const pState = router.sessionState(pid);

    const launch = await router.spawnSubagent(pState, "research", "smol", true);
    const short = /Started background subagent ([0-9a-f]+)/.exec(launch)![1]!;
    await waitFor(() => sub.isStreaming);

    // Subagent inherited the parent's ownerMessages and kept its task in delegatedMessages.
    const subRun = begun.find((b) => b.id !== pid)!;
    expect(subRun.ownerMessages).toEqual(["start"]);
    expect(subRun.delegatedMessages).toEqual(["research"]);

    // Status shows +1 sub even when parent is idle; idle disposal skips parent while background sub runs; delete is refused.
    expect(router.status("discord:c1")).toMatchObject({ running: true, subagents: 1 });
    expect(await router.statusReport(place)).toContain(`1 running (${short}:`);
    expect(await router.deleteSession(place, pid, true)).toContain("is running; /stop");
    clock += 60 * 60_000;
    await router.sweepIdle();
    expect(parent.disposed).toBe(false);

    // Finish background subagent while parent is idle -> queues wake-up run on parent.
    hold.release("found 3 clues");
    await router.whenIdle(place);
    await waitFor(() => out.replies.some((r) => r.includes("subagent finished: summary")));
    expect(parent.prompts.at(-1)).toContain(`[Subagent ${short} finished (text)]`);
    expect(parent.prompts.at(-1)).toContain("found 3 clues");
    const wakeRun = begun.at(-1)!;
    expect(wakeRun.id).toBe(pid);
    expect(wakeRun.ownerMessages).toEqual([]);
    expect(wakeRun.nonOwnerContext?.[0]).toContain("Notification from a background subagent");
    expect(store.get(pid)?.runOwnerTexts).toEqual([]);
  });

  test("background subagent steers active parent run without polluting ownerMessages or run_owner_texts", async () => {
    const parent = new FakeAgent();
    const pHold = parent.hold();
    const sub = new FakeAgent();
    const sHold = sub.hold();
    const out = recorder();
    const ownerNotes: string[] = [];
    const nonOwnerNotes: string[] = [];
    const approvals = {
      beginRun: () => {},
      noteOwnerMessage: (_id: string, text: string) => { ownerNotes.push(text); },
      noteNonOwnerContext: (_id: string, text: string) => { nonOwnerNotes.push(text); },
      endRun: () => {},
      pending: () => false,
      answer: async () => "nothing" as const,
      answerById: async () => false,
      clearSession: () => {},
      move: async () => false,
      confirm: async () => false,
    };
    const { router, store } = setup({
      opts: {
        approvals,
        open: async () => parent,
        openSubagent: async () => sub,
        outgoingFor: () => out,
      },
    });
    await router.message(place, out, "start");
    await waitFor(() => parent.isStreaming);
    const pid = store.attached("discord:c1")!.id;
    const pState = router.sessionState(pid);

    const launch = await router.spawnSubagent(pState, "bg", "smol", true);
    const short = /Started background subagent ([0-9a-f]+)/.exec(launch)![1]!;
    await waitFor(() => sub.isStreaming);
    sHold.release("bg result");
    await waitFor(() => parent.steered.length === 1);
    expect(parent.steered[0]).toContain(`[Subagent ${short} finished (text)]`);
    expect(parent.steered[0]).toContain("bg result");
    expect(ownerNotes).toEqual([]);
    expect(nonOwnerNotes).toHaveLength(1);
    expect(nonOwnerNotes[0]).toContain("Notification from a background subagent");
    expect(store.get(pid)?.runOwnerTexts).toEqual(["start"]);
    pHold.release("all done");
    await router.whenIdle(place);
  });

  test("subagent_send steers running background subagent via delegatedMessages, never noteOwnerMessage", async () => {
    const sub = new FakeAgent();
    const hold1 = sub.hold();
    sub.replyWith("after queued follow-up");
    const out = recorder();
    const ownerNotes: string[] = [];
    const delegatedNotes: string[] = [];
    const approvals = {
      beginRun: () => {},
      noteOwnerMessage: (_id: string, text: string) => { ownerNotes.push(text); },
      noteDelegatedMessage: (_id: string, text: string) => { delegatedNotes.push(text); },
      endRun: () => {},
      pending: () => false,
      answer: async () => "nothing" as const,
      answerById: async () => false,
      clearSession: () => {},
      move: async () => false,
      confirm: async () => false,
    };
    const { router, store } = setup({
      opts: {
        approvals,
        openSubagent: async () => sub,
        outgoingFor: () => out,
      },
    });
    const { state } = await parentIn(router, store);
    const pState = stateOf(state);
    const launch = await router.spawnSubagent(pState, "bg", "smol", true);
    const short = /Started background subagent ([0-9a-f]+)/.exec(launch)![1]!;
    await waitFor(() => sub.isStreaming);

    expect(await router.sendToSubagent(pState, short, "focus on tests")).toBe(`Steered subagent ${short}.`);
    expect(sub.steered).toEqual(["focus on tests"]);
    expect(ownerNotes).toEqual([]);
    expect(delegatedNotes).toEqual(["focus on tests"]);

    // Simulate unsteerable finishing window -> queues continuation instead.
    sub.steerError = new Error("cannot steer now");
    expect(await router.sendToSubagent(pState, short, "second check")).toBe(`Queued for subagent ${short}.`);
    hold1.release("first part");
    await waitFor(() => sub.prompts.includes("second check"));
    await router.whenIdle(place);
  });

  test("subagent_send can continue a stopped or failed subagent, and /stop stops running background subagent without waking parent", async () => {
    const sub = new FakeAgent();
    const hold = sub.hold();
    sub.replyWith("resumed ok");
    const parent = new FakeAgent();
    const out = recorder();
    const { router, store } = setup({
      opts: {
        open: async () => parent,
        openSubagent: async () => sub,
        outgoingFor: () => out,
      },
    });
    await router.message(place, out, "hi");
    await router.whenIdle(place);
    const pState = router.sessionState(store.attached("discord:c1")!.id);

    const launch = await router.spawnSubagent(pState, "work", "smol", true);
    const short = /Started background subagent ([0-9a-f]+)/.exec(launch)![1]!;
    await waitFor(() => sub.isStreaming);

    // /stop while parent is idle stops the running background subagent and does not wake parent.
    expect(await router.stop(place)).toBe("Stopped.");
    await waitFor(() => !sub.isStreaming);
    await new Promise((r) => setTimeout(r, 20));
    expect(parent.prompts).toEqual(["hi"]);

    // Stopped subagent remains resumable via subagent_send.
    const resumed = await router.sendToSubagent(pState, short, "continue please");
    expect(resumed).toBe(`[subagent ${short}]\nresumed ok`);

    void hold;
  });

  test("cron task refuses background: true, and foreground subagent skips Reflect", async () => {
    let reflectCalls = 0;
    const sub = new FakeAgent();
    sub.replyWith("sub answer");
    const parent = new FakeAgent();
    let cronBgError = "";
    parent.script(async (self) => {
      const pState = stateOf(internals(router).sessions.values().find((x) => !(x as { persist: boolean }).persist && x !== stateOf(x)));
      void pState;
      self.emit({ role: "assistant", content: [{ type: "text", text: "cron done" }], stopReason: "stop" });
    });
    let router!: Router;
    const store = new SessionStore(openDb(":memory:"));
    router = new Router({
      store,
      open: async (r) => {
        const a = new FakeAgent();
        a.script(async (self) => {
          const ps = router.sessionState(r.sessionId);
          try {
            await router.spawnSubagent(ps, "bg", "smol", true);
          } catch (e) {
            cronBgError = (e as Error).message;
          }
          await router.spawnSubagent(ps, "fg", "smol", false);
          self.emit({ role: "assistant", content: [{ type: "text", text: "cron ok" }], stopReason: "stop" });
        });
        return a;
      },
      openSubagent: async () => sub,
      outgoingFor: () => recorder(),
      defaultRole: { primary, fallback: [] },
      roles,
      runs,
      sessions,
      commands: new CommandRegistry(),
      reflect: {
        reflector: { review: async () => { reflectCalls++; return { kind: "ok" }; } },
        maxChars: 12000,
        withheld: [],
        revise: async () => undefined,
      },
      log: quiet,
    });
    await router.unattended(place, "run cron", [], { primary, fallback: [] });
    expect(cronBgError).toContain("not available in cron tasks");
    // Only the cron parent itself (if toolCalls > 0, actually cron parent had 0 toolCalls in FakeAgent) or 0 reflect calls: subagent never triggers reflect!
    expect(reflectCalls).toBe(0);
  });

  test("detailed progress after parent ends: Discord skips detail lines, TUI keeps receiving them", async () => {
    const discordOut = recorder();
    const tuiOut = recorder();
    const subD = new FakeAgent();
    subD.script(async (a, _t, events) => {
      events?.onToolStart?.("bash", { command: "echo hi" });
      events?.onToolEnd?.("bash", { command: "echo hi" }, "hi", false);
      a.emit({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
    });
    const subT = new FakeAgent();
    subT.script(async (a, _t, events) => {
      events?.onToolStart?.("bash", { command: "echo tui" });
      events?.onToolEnd?.("bash", { command: "echo tui" }, "tui", false);
      a.emit({ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" });
    });
    const { router, store } = setup({
      runs: { progress: "detailed" },
      opts: {
        openSubagent: async (r) => (r.platform === "discord" ? subD : subT),
        outgoingFor: (k) => (k.startsWith("discord:") ? discordOut : tuiOut),
      },
    });
    const tuiPlace: Place = { platform: "tui", key: "tui", title: "terminal" };

    await router.message(place, discordOut, "hi");
    await router.whenIdle(place);
    const dParent = router.sessionState(store.attached("discord:c1")!.id);
    await router.spawnSubagent(dParent, "bg", "smol", true);
    await waitFor(() => discordOut.replies.length >= 2);
    expect(discordOut.detailLines).toEqual([]);

    await router.message(tuiPlace, tuiOut, "hi");
    await router.whenIdle(tuiPlace);
    const tParent = router.sessionState(store.attached("tui:tui")!.id);
    await router.spawnSubagent(tParent, "bg", "smol", true);
    await waitFor(() => tuiOut.replies.length >= 2);
    expect(tuiOut.detailLines.length).toBe(1);
    expect(tuiOut.detailLines[0]).toContain("echo tui");
  });

  test("subagentSendTool passes id, message, and background", async () => {
    const calls: unknown[] = [];
    const tool = subagentSendTool({
      send: async (id, message, background) => {
        calls.push({ id, message, background });
        return "sent";
      },
    });
    const r = await tool.execute("1", { id: "abcd", message: "go", background: true }, undefined, undefined, undefined as never);
    expect(r.content[0]).toEqual({ type: "text", text: "sent" });
    expect(calls).toEqual([{ id: "abcd", message: "go", background: true }]);
  });
});

test("a cron parent's subagent inherits the entry body as the owner's words", async () => {
  const begun: { id: string; ownerMessages?: string[]; delegatedMessages?: string[] }[] = [];
  const approvals = {
    beginRun: (id: string, info: { ownerMessages?: string[]; delegatedMessages?: string[] }) => { begun.push({ id, ...info }); },
    noteOwnerMessage: () => {},
    endRun: () => {},
    pending: () => false,
    answer: async () => "nothing" as const,
    answerById: async () => false,
    clearSession: () => {},
    move: async () => false,
    confirm: async () => false,
  };
  let router!: Router;
  const { router: r } = setup({
    opts: {
      approvals,
      open: async (open) => {
        const parent = new FakeAgent();
        parent.script(async (self) => {
          await router.runSubagent(router.sessionState(open.sessionId), "task text", "smol");
          self.emit({ role: "assistant", content: [{ type: "text", text: "parent done" }], stopReason: "stop" });
        });
        return parent;
      },
      openSubagent: async () => {
        const sub = new FakeAgent();
        sub.replyWith("sub done");
        return sub;
      },
    },
  });
  router = r;
  const reply = await router.unattended(place, "cron entry body", [], { primary, fallback: [] });
  expect(reply).toContain("parent done");
  const subRun = begun.find((b) => b.delegatedMessages !== undefined)!;
  expect(subRun.ownerMessages).toEqual(["cron entry body"]);
  expect(subRun.delegatedMessages).toEqual(["task text"]);
});

test("a cron parent's subagent asks like its parent", async () => {
  const begun: { id: string; attended?: boolean; cron?: { entry: string }; delegatedMessages?: string[] }[] = [];
  const approvals = {
    beginRun: (id: string, info: { attended: boolean; cron?: { entry: string }; delegatedMessages?: string[] }) => { begun.push({ id, ...info }); },
    noteOwnerMessage: () => {},
    endRun: () => {},
    pending: () => false,
    answer: async () => "nothing" as const,
    answerById: async () => false,
    clearSession: () => {},
    move: async () => false,
    confirm: async () => false,
  };
  let router!: Router;
  const { router: r } = setup({
    opts: {
      approvals,
      open: async (open) => {
        const parent = new FakeAgent();
        parent.script(async (self) => {
          await router.runSubagent(router.sessionState(open.sessionId), "task text", "smol");
          self.emit({ role: "assistant", content: [{ type: "text", text: "parent done" }], stopReason: "stop" });
        });
        return parent;
      },
      openSubagent: async () => {
        const sub = new FakeAgent();
        sub.replyWith("sub done");
        return sub;
      },
    },
  });
  router = r;
  const reply = await router.unattended(place, "cron entry body", [], { primary, fallback: [] }, { entryName: "nightly" });
  expect(reply).toContain("parent done");
  const subRun = begun.find((b) => b.delegatedMessages !== undefined)!;
  expect(subRun.cron).toEqual({ entry: "nightly" });
  expect(subRun.attended).toBe(false);
});

test("a cron parent's running subagent still refuses subagent_send", async () => {
  const sub = new FakeAgent();
  const held = sub.hold();
  let parentState!: ParentState;
  let subId = "";
  let router!: Router;
  const { router: r } = setup({
    opts: {
      open: async (open) => {
        const parent = new FakeAgent();
        parent.script(async (self) => {
          parentState = router.sessionState(open.sessionId);
          await router.runSubagent(parentState, "task text", "smol");
          self.emit({ role: "assistant", content: [{ type: "text", text: "parent done" }], stopReason: "stop" });
        });
        return parent;
      },
      openSubagent: async (open) => {
        subId = open.sessionId;
        return sub;
      },
    },
  });
  router = r;
  const run = router.unattended(place, "cron entry body", [], { primary, fallback: [] }, { entryName: "nightly" });
  await waitFor(() => sub.isStreaming);

  await expect(router.sendToSubagent(parentState, subId, "more")).rejects.toThrow(/is no longer available/);
  expect(sub.steered).toEqual([]);
  expect(sub.prompts).toEqual(["task text"]);

  held.release("sub done");
  expect(await run).toContain("parent done");
});
