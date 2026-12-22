import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { ApprovalControl, RunInfo } from "../../src/approval/service.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import type { Place } from "../../src/gateway/platform.ts";
import { Router, type OpenRequest } from "../../src/gateway/router.ts";
import { RESUME_PROMPT, RunInterruptedError } from "../../src/gateway/router-core.ts";
import { openDb, SessionStore } from "../../src/store/db.ts";
import { FakeAgent, recorder, type Recorder } from "../fakes.ts";

const place: Place = { platform: "discord", key: "c1", title: "general" };
const placeKey = "discord:c1";
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const runs = {
  maxTurns: 200,
  maxMinutes: 20,
  progressEvery: 10,
  progress: "default" as const,
  cleanupProgress: false,
  busyInput: "steer" as const,
  autoResume: true,
};
const sessions = { idleDisposeMinutes: 30, compactAt: 0.7 };
const defaultRole = { primary: { provider: "p", model: "a" }, fallback: [] };

let dir: string;
let dbPath: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-resume-"));
  dbPath = join(dir, "rho.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 300 && !cond(); i++) await new Promise((r) => setTimeout(r, 2));
  expect(cond()).toBe(true);
}

function makeRouter(
  store: SessionStore,
  o: {
    outs?: Map<string, Recorder | undefined>;
    nextAgent?: (r: OpenRequest) => FakeAgent;
    approvals?: ApprovalControl;
    autoResume?: boolean;
  } = {},
) {
  const openCalls: OpenRequest[] = [];
  const agents: FakeAgent[] = [];
  const defaultOut = recorder();
  const router = new Router({
    store,
    open: async (r) => {
      openCalls.push(r);
      const a = o.nextAgent ? o.nextAgent(r) : new FakeAgent();
      agents.push(a);
      return a;
    },
    outgoingFor: (k) => (o.outs && o.outs.has(k) ? o.outs.get(k) : defaultOut),
    defaultRole,
    runs: { ...runs, autoResume: o.autoResume ?? true },
    sessions,
    commands: new CommandRegistry(),
    log: quiet,
    ...(o.approvals ? { approvals: o.approvals } : {}),
  });
  return { router, openCalls, agents, defaultOut };
}

function makeDanglingSessionFile(sessionDir: string): string {
  const sm = SessionManager.create(sessionDir, sessionDir);
  const file = sm.getSessionFile()!;
  sm.appendMessage({ role: "user", content: "original prompt", timestamp: 1 });
  sm.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "echo hi" } }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse",
    timestamp: 2,
  });
  return file;
}

describe("v6 Part 2: resuming runs after a restart", () => {
  test("clean stop leaves running=1; next start repairs dangling tool call, resumes with RESUME_PROMPT, preserves modelOverride, and resets running/resumeCount on completion", async () => {
    const db1 = openDb(dbPath);
    const store1 = new SessionStore(db1);
    const file = makeDanglingSessionFile(dir);

    const firstAgent = new FakeAgent();
    firstAgent.sessionFile = file;
    firstAgent.hold();

    const { router: router1, defaultOut: out1 } = makeRouter(store1, { nextAgent: () => firstAgent });
    store1.create({ id: "s-1", platform: "discord", attachedPlace: placeKey, attachedTitle: "general", reportPlace: placeKey, reportTitle: "general", now: 1 });
    store1.setFile("s-1", file);
    store1.setTitle("s-1", "Deploy fix");
    store1.setModelOverride("s-1", "anthropic/claude-sonnet");

    const msgOut = recorder();
    void router1.message(place, msgOut, "do the deployment");
    await waitFor(() => store1.get("s-1")?.running === true && firstAgent.prompts.length === 1);

    await router1.shutdown();
    expect(store1.get("s-1")?.running).toBe(true);
    expect(store1.get("s-1")?.resumeCount).toBe(0);
    expect(msgOut.replies).toEqual([]);
    db1.close();

    // Restart with a fresh DB handle and fresh Router.
    const db2 = openDb(dbPath);
    const store2 = new SessionStore(db2);
    const resumedAgent = new FakeAgent().replyWith("resumed and done");
    resumedAgent.sessionFile = file;
    const out2 = recorder();
    const { router: router2, openCalls } = makeRouter(store2, {
      outs: new Map([[placeKey, out2]]),
      nextAgent: () => resumedAgent,
    });

    const count = await router2.resumeInterrupted();
    expect(count).toBe(1);
    await router2.whenIdle(place);

    // Dangling tool call was repaired before the model ran.
    const ctx = SessionManager.open(file).buildSessionContext();
    expect(ctx.messages.some((m) => m.role === "toolResult" && (m as { toolCallId: string }).toolCallId === "tc-1")).toBe(true);

    // Model override preserved; original prompt NOT repeated.
    expect(openCalls).toHaveLength(1);
    expect(openCalls[0]!.model).toEqual({ provider: "anthropic", model: "claude-sonnet" });
    expect(resumedAgent.prompts).toEqual([RESUME_PROMPT]);
    expect(out2.replies.some((r) => r.includes("Resuming Deploy fix"))).toBe(true);
    expect(out2.replies).toContain("resumed and done");

    // Normal completion clears running and resets resumeCount to 0.
    expect(store2.get("s-1")?.running).toBe(false);
    expect(store2.get("s-1")?.resumeCount).toBe(0);
    expect(out1.replies).toEqual([]);
    db2.close();
  });

  test("a resumed run's approvals hear the owner's recorded words, not RESUME_PROMPT", async () => {
    const store = new SessionStore(openDb(dbPath));
    store.create({ id: "s-own", platform: "discord", attachedPlace: placeKey, attachedTitle: "general", reportPlace: placeKey, reportTitle: "general", now: 1 });
    const begun: RunInfo[] = [];
    const approvals = {
      beginRun: (_pl: string, r: RunInfo) => { begun.push(r); },
      noteOwnerMessage() {}, endRun() {}, pending: () => false,
      answer: async () => "none" as const, answerById: async () => false, clearSession() {},
      move: async () => true, confirm: async () => true,
    } as unknown as ApprovalControl;

    const held = new FakeAgent();
    held.hold();
    const { router: r1 } = makeRouter(store, { nextAgent: () => held, approvals });
    void r1.message(place, recorder(), "do the deployment");
    await waitFor(() => held.prompts.length === 1);
    expect(store.get("s-own")?.runOwnerTexts).toEqual(["do the deployment"]);
    await r1.shutdown();
    expect(store.get("s-own")?.runOwnerTexts).toEqual(["do the deployment"]);

    const resumed = new FakeAgent().replyWith("done");
    const { router: r2 } = makeRouter(store, { nextAgent: () => resumed, approvals });
    expect(await r2.resumeInterrupted()).toBe(1);
    await r2.whenIdle(place);
    expect(resumed.prompts).toEqual([RESUME_PROMPT]);
    const last = begun.at(-1)!;
    expect(last.attended).toBe(true);
    expect(last.ownerMessages).toEqual(["do the deployment"]);
    // The run finished: nothing is left to resume, so the recorded words go.
    expect(store.get("s-own")?.runOwnerTexts).toEqual([]);
  });

  test("with [runs] auto_resume off, a cut-off run is stopped silently and not resumed on start", async () => {
    const store = new SessionStore(openDb(dbPath));
    store.create({ id: "s-off", platform: "discord", attachedPlace: placeKey, attachedTitle: "general", reportPlace: placeKey, reportTitle: "general", now: 1 });
    store.setTitle("s-off", "Long job");
    const held = new FakeAgent();
    held.hold();
    const msgOut = recorder();
    const { router: r1 } = makeRouter(store, { nextAgent: () => held, autoResume: false });
    void r1.message(place, msgOut, "do the long job");
    await waitFor(() => held.prompts.length === 1);
    await r1.shutdown();
    expect(msgOut.replies.some((r) => r.includes("rho is restarting"))).toBe(false);
    expect(store.get("s-off")?.running).toBe(true);

    const never = new FakeAgent().replyWith("should never run");
    const out2 = recorder();
    const { router: r2 } = makeRouter(store, { outs: new Map([[placeKey, out2]]), nextAgent: () => never, autoResume: false });
    expect(await r2.resumeInterrupted()).toBe(0);
    expect(never.prompts).toEqual([]);
    expect(store.get("s-off")).toMatchObject({ running: false, resumeCount: 0, runOwnerTexts: [] });
    expect(out2.replies).toEqual([]);
  });

  test("crash (running=1 left without shutdown) resumes on start; second interruption trips crash-loop guard", async () => {
    const db = openDb(dbPath);
    const store = new SessionStore(db);
    store.create({ id: "s-crash", platform: "discord", attachedPlace: placeKey, attachedTitle: "general", reportPlace: placeKey, reportTitle: "general", now: 1 });
    store.setTitle("s-crash", "Flaky task");
    store.setRunning("s-crash", true);

    // First restart: resumed run is interrupted again by shutdown.
    const agent1 = new FakeAgent();
    agent1.hold();
    const out1 = recorder();
    const { router: r1 } = makeRouter(store, { outs: new Map([[placeKey, out1]]), nextAgent: () => agent1 });

    expect(await r1.resumeInterrupted()).toBe(1);
    await waitFor(() => agent1.prompts.length === 1);
    expect(store.get("s-crash")?.resumeCount).toBe(1);
    await r1.shutdown();
    expect(store.get("s-crash")?.running).toBe(true);
    expect(store.get("s-crash")?.resumeCount).toBe(1);

    // Second restart: crash-loop guard stops automatic resume and posts notice.
    const agent2 = new FakeAgent().replyWith("should never run");
    const out2 = recorder();
    const { router: r2 } = makeRouter(store, { outs: new Map([[placeKey, out2]]), nextAgent: () => agent2 });

    expect(await r2.resumeInterrupted()).toBe(0);
    expect(agent2.prompts).toEqual([]);
    expect(store.get("s-crash")?.running).toBe(false);
    expect(store.get("s-crash")?.resumeCount).toBe(0);
    expect(out2.replies.some((r) => r.includes("interrupted twice and was not resumed"))).toBe(true);
    db.close();
  });

  test("detached session resumes and posts notice and reply to its report place", async () => {
    const db = openDb(dbPath);
    const store = new SessionStore(db);
    store.create({ id: "s-det", platform: "discord", attachedPlace: null, attachedTitle: null, reportPlace: placeKey, reportTitle: "general", now: 1 });
    store.setTitle("s-det", "Background job");
    store.setRunning("s-det", true);

    const out = recorder();
    const agent = new FakeAgent().replyWith("finished in background");
    const { router } = makeRouter(store, { outs: new Map([[placeKey, out]]), nextAgent: () => agent });

    expect(await router.resumeInterrupted()).toBe(1);
    await waitFor(() => store.get("s-det")?.running === false);

    expect(out.replies.some((r) => r.includes("Resuming after restart"))).toBe(true);
    expect(out.replies.some((r) => r.includes("Background job") && r.includes("finished in background"))).toBe(true);
    db.close();
  });

  test("unreachable attached place detaches the session and still runs to completion without throwing", async () => {
    const db = openDb(dbPath);
    const store = new SessionStore(db);
    store.create({ id: "s-gone", platform: "discord", attachedPlace: "discord:deleted", attachedTitle: "deleted", reportPlace: "discord:deleted", reportTitle: "deleted", now: 1 });
    store.setRunning("s-gone", true);

    const agent = new FakeAgent().replyWith("completed silently");
    const { router } = makeRouter(store, {
      outs: new Map([["discord:deleted", undefined]]),
      nextAgent: () => agent,
    });

    expect(await router.resumeInterrupted()).toBe(1);
    await waitFor(() => store.get("s-gone")?.running === false);

    expect(store.get("s-gone")?.attachedPlace).toBeNull();
    expect(agent.prompts).toEqual([RESUME_PROMPT]);
    db.close();
  });

  test("WebUI drain lets in-flight run finish naturally, posts its reply and clears running=0 (no resume on next start)", async () => {
    const db = openDb(dbPath);
    const store = new SessionStore(db);
    const agent = new FakeAgent();
    const gate = agent.hold();
    const { router } = makeRouter(store, { nextAgent: () => agent });
    const out = recorder();

    void router.message(place, out, "work");
    await waitFor(() => agent.prompts.length === 1);
    const sid = store.attached(placeKey)!.id;
    expect(store.get(sid)?.running).toBe(true);

    const draining = router.drain();
    gate.release("finished cleanly");
    await draining;

    expect(out.replies).toEqual(["finished cleanly"]);
    expect(store.get(sid)?.running).toBe(false);
    expect(store.runningSessions()).toEqual([]);
    db.close();
  });

  test("unattended reports sessionFile before prompt and throws RunInterruptedError on shutdown", async () => {
    const db = openDb(dbPath);
    const store = new SessionStore(db);
    const agent = new FakeAgent();
    agent.sessionFile = join(dir, "cron-1.jsonl");
    agent.hold();
    const { router } = makeRouter(store, { nextAgent: () => agent });

    const seenFiles: string[] = [];
    const run = router.unattended(place, "run cron", [], defaultRole, {
      persistFile: true,
      onSessionFile: (f) => seenFiles.push(f),
    });
    await waitFor(() => agent.prompts.length === 1);
    expect(seenFiles).toEqual([join(dir, "cron-1.jsonl")]);

    await router.shutdown();
    await expect(run).rejects.toBeInstanceOf(RunInterruptedError);
    db.close();
  });

  test("a resumed wake run (run_owner_texts = []) keeps ownerMessages empty", async () => {
    const store = new SessionStore(openDb(dbPath));
    store.create({ id: "s-wake", platform: "discord", attachedPlace: placeKey, attachedTitle: "general", reportPlace: placeKey, reportTitle: "general", now: 1 });
    store.setRunning("s-wake", true);
    store.setRunOwnerTexts("s-wake", []);
    const begun: RunInfo[] = [];
    const approvals = {
      beginRun: (_pl: string, r: RunInfo) => { begun.push(r); },
      noteOwnerMessage() {}, endRun() {}, pending: () => false,
      answer: async () => "none" as const, answerById: async () => false, clearSession() {},
      move: async () => true, confirm: async () => true,
    } as unknown as ApprovalControl;

    const resumed = new FakeAgent().replyWith("wake resumed");
    const { router } = makeRouter(store, { nextAgent: () => resumed, approvals });
    expect(await router.resumeInterrupted()).toBe(1);
    await router.whenIdle(place);
    expect(begun.at(-1)!.ownerMessages).toEqual([]);
  });
});
