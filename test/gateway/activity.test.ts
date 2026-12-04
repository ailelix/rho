import { describe, expect, test } from "bun:test";
import type { Place } from "../../src/gateway/platform.ts";
import { Router, type RouterOptions } from "../../src/gateway/router.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import { openDb, SessionStore } from "../../src/store/db.ts";
import { RunStore, type RunRecord } from "../../src/store/runs.ts";
import type { ResolvedRole } from "../../src/models/roles.ts";
import type { SessionState, Trigger } from "../../src/gateway/router-core.ts";
import { FakeAgent, recorder } from "../fakes.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const primary = { provider: "p", model: "a" };
const smol = { provider: "p", model: "sm" };
const roles = new Map<string, ResolvedRole | null>([
  ["default", { primary, fallback: [] }],
  ["smol", { primary: smol, fallback: [] }],
]);
const runs = { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default" as const, cleanupProgress: false, busyInput: "steer" as const, autoResume: true };
const sessions = { idleDisposeMinutes: 30, compactAt: 0.7 };

function setup() {
  const db = openDb(":memory:");
  const store = new SessionStore(db);
  const clock = { t: 1_000_000 };
  const waiters: { pred: (r: RunRecord) => boolean; resolve: () => void }[] = [];
  const runStore = new RunStore(db, {
    now: () => clock.t,
    onChange: (r) => {
      for (const w of [...waiters]) {
        if (!w.pred(r)) continue;
        waiters.splice(waiters.indexOf(w), 1);
        w.resolve();
      }
    },
  });
  const parentAgents: FakeAgent[] = [];
  const openedParentAgents: FakeAgent[] = [];
  const subAgents: FakeAgent[] = [];
  const router = new Router({
    store,
    runStore,
    open: async () => {
      const agent = parentAgents.shift() ?? new FakeAgent();
      openedParentAgents.push(agent);
      return agent;
    },
    openSubagent: async () => subAgents.shift() ?? new FakeAgent(),
    outgoingFor: () => recorder(),
    defaultRole: { primary, fallback: [] },
    roles,
    runs,
    sessions,
    commands: new CommandRegistry(),
    now: () => clock.t,
    log: quiet,
  } satisfies RouterOptions);
  const id = "sess-1";
  store.create({
    id, platform: place.platform, attachedPlace: `${place.platform}:${place.key}`, attachedTitle: place.title,
    reportPlace: `${place.platform}:${place.key}`, reportTitle: place.title, now: clock.t,
  });
  /** Resolves on the next record that matches; the store's records are the run's real completion signal. */
  const waitForRun = (pred: (r: RunRecord) => boolean): Promise<void> => {
    if (runStore.list().some(pred)) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    waiters.push({ pred, resolve });
    return promise;
  };
  return { db, store, runStore, router, clock, parentAgents, openedParentAgents, subAgents, id, waitForRun };
}

type Internals = {
  sessions: Map<string, SessionState>;
  runLoop(s: SessionState, o: { text: string; role: ResolvedRole; attended: boolean; trigger: Trigger }): Promise<unknown>;
};

/** Resolves once the agent's prompt starts, so a stop lands while the run is really streaming. */
function promptBarrier(agent: FakeAgent): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const original = agent.prompt.bind(agent);
  agent.prompt = async (...args: Parameters<FakeAgent["prompt"]>) => {
    resolve();
    return original(...args);
  };
  return promise;
}

describe("Activity run records from the Router", () => {
  test("a chat run is stored with its session, place, turns and reply head", async () => {
    const { db, runStore, router, id, waitForRun } = setup();
    await router.message(place, recorder(), "hello");
    await waitForRun((r) => r.kind === "chat" && r.status !== "running");
    await router.whenIdle(place);
    const [run] = runStore.list({ kinds: ["chat"] });
    expect(run).toMatchObject({
      kind: "chat",
      sessionId: id,
      place: "discord:c1",
      trigger: "message",
      status: "done",
      turns: 0,
      replyHead: "ok",
    });
    db.close();
  });

  test("a cron task is stored unattended, without a session and with its entry id", async () => {
    const { db, runStore, router } = setup();
    const role = roles.get("default")!;
    const reply = await router.unattended(place, "summarise", [], role, { cronEntryId: "entry-1", roleName: "cron" });
    expect(reply).toBe("ok");
    const [run] = runStore.list({ kinds: ["cron"] });
    expect(run).toMatchObject({ kind: "cron", sessionId: null, place: "discord:c1", cronEntryId: "entry-1", trigger: "cron", status: "done" });
    db.close();
  });

  test("a subagent run has kind subagent, no place, and its parent session", async () => {
    const { db, runStore, router, id, waitForRun, subAgents } = setup();
    await router.message(place, recorder(), "hello");
    await waitForRun((r) => r.kind === "chat" && r.status !== "running");
    await router.whenIdle(place);
    const state = (router as unknown as Internals).sessions.get(id)!;
    const sub = new FakeAgent();
    sub.replyWith("sub reply");
    subAgents.push(sub);
    expect(await router.runSubagent(state, "do it", "smol")).toContain("sub reply");
    const run = runStore.list({ kinds: ["subagent"] })[0]!;
    expect(run).toMatchObject({ kind: "subagent", sessionId: id, place: null, trigger: "subagent", status: "done", replyHead: "sub reply" });
    db.close();
  });

  test("goal and resume triggers get their own kinds", async () => {
    const { db, runStore, router, id, waitForRun } = setup();
    await router.message(place, recorder(), "hello");
    await waitForRun((r) => r.kind === "chat" && r.status !== "running");
    await router.whenIdle(place);
    const state = (router as unknown as Internals).sessions.get(id)!;
    const role = roles.get("default")!;
    await (router as unknown as Internals).runLoop(state, { text: "round", role, attended: true, trigger: "goal" });
    await (router as unknown as Internals).runLoop(state, { text: "resume", role, attended: true, trigger: "resume" });
    expect(runStore.list({ kinds: ["goal"] })).toHaveLength(1);
    expect(runStore.list({ kinds: ["resume"] })).toHaveLength(1);
    db.close();
  });

  test("a thrown run finishes failed rather than staying running", async () => {
    const { db, runStore, router, id, parentAgents, waitForRun } = setup();
    const failing = new FakeAgent();
    failing.script(() => { throw new Error("model exploded"); });
    parentAgents.push(failing);
    await router.message(place, recorder(), "hello").catch(() => {});
    await waitForRun((r) => r.status !== "running");
    await router.whenIdle(place);
    expect(runStore.list()[0]).toMatchObject({ sessionId: id, status: "failed" });
    db.close();
  });
});

describe("Router.stopRun", () => {
  test("stops an attended run by its run id", async () => {
    const { db, runStore, router, parentAgents } = setup();
    const agent = new FakeAgent();
    agent.hold();
    const prompted = promptBarrier(agent);
    parentAgents.push(agent);
    await router.message(place, recorder(), "work");
    await prompted;
    const runId = runStore.running()[0]!.id;
    expect(await router.stopRun(runId)).toBe("Stopped.");
    await router.whenIdle(place);
    expect(agent.aborted).toBe(1);
    expect(runStore.get(runId)).toMatchObject({ status: "stopped" });
    expect(await router.stopRun(runId)).toBeUndefined();
    db.close();
  });

  test("stops a running cron task by its run id even though the record has no session", async () => {
    const { db, runStore, router, parentAgents } = setup();
    const agent = new FakeAgent();
    agent.hold();
    const prompted = promptBarrier(agent);
    parentAgents.push(agent);
    const role = roles.get("default")!;
    const done = router.unattended(place, "summarise", [], role, { cronEntryId: "entry-1", roleName: "cron" });
    await prompted;
    const run = runStore.list({ kinds: ["cron"] })[0]!;
    expect(run).toMatchObject({ status: "running", sessionId: null });
    expect(await router.stopRun(run.id)).toBe("Stopped.");
    expect(await done).toContain("Stopped");
    expect(agent.aborted).toBe(1);
    expect(runStore.get(run.id)).toMatchObject({ status: "stopped" });
    db.close();
  });

  test("stopping a subagent run stops only the subagent, not its parent", async () => {
    const { db, store, runStore, router, openedParentAgents, subAgents, id } = setup();
    await router.message(place, recorder(), "hello");
    await router.whenIdle(place);
    const parentAgent = openedParentAgents[0]!;
    const state = (router as unknown as Internals).sessions.get(id)!;
    const sub = new FakeAgent();
    sub.hold();
    const prompted = promptBarrier(sub);
    subAgents.push(sub);
    const done = router.runSubagent(state, "do it", "smol");
    await prompted;
    const run = runStore.list({ kinds: ["subagent"] }).find((r) => r.status === "running")!;
    expect(await router.stopRun(run.id)).toBe("Stopped.");
    await done;
    expect(sub.aborted).toBe(1);
    expect(parentAgent.aborted).toBe(0);
    expect(runStore.get(run.id)).toMatchObject({ status: "stopped", place: null });
    expect(store.attached("discord:c1")!.id).toBe(id);
    db.close();
  });
});
