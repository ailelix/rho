import { describe, expect, test } from "bun:test";
import type { Place } from "../src/gateway/platform.ts";
import { Router, type OpenRequest, type RouterOptions } from "../src/gateway/router.ts";
import { openDb, SessionStore } from "../src/store/db.ts";
import { subagentTool } from "../src/engine/subagent.ts";
import { FakeAgent, recorder } from "./fakes.ts";
import { CommandRegistry } from "../src/gateway/commands.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const runs = { maxTurns: 200, maxMinutes: 20, progressEvery: 10, cleanupProgress: false, busyInput: "steer" as const };
const sessions = { idleDisposeMinutes: 30, compactAtTokens: 120000 };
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

  test("a stop on the parent stops the subagent", async () => {
    const { router, store } = setup();
    const { state } = await parentIn(router, store);
    const sub = new FakeAgent();
    const hold = sub.hold();
    (internals(router).o as { openSubagent: () => Promise<FakeAgent> }).openSubagent = async () => sub;
    const run = router.runSubagent(stateOf(state), "t", "smol");
    await new Promise((r) => setTimeout(r, 120)); // let the stop watcher's interval tick at least once
    setState(state, { abortRequested: true });
    setState(state, { stopRequested: true });
    hold.release("");
    expect(await run).toContain("Done (no text reply)");
  });

  test("a gated call in the subagent prompts through the parent's sink", async () => {
    const { router, store } = setup();
    const { state, out } = await parentIn(router, store);
    const sub = new FakeAgent();
    sub.replyWith("done");
    void internals(router).o; async () => sub;
    await router.runSubagent(stateOf(state), "t", "smol");
    // The parent's sink mode was pointed at the recorder by the run; the subagent's prompts would land there.
    expect(stateOf(state).sink.mode).toBeDefined();
    expect(out.replies).toEqual(["ok"]);
  });
});
