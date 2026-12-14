import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebConfig } from "../../src/config/load.ts";
import type { PendingApproval } from "../../src/approval/service.ts";
import type { ApprovalChoice } from "../../src/approval/view.ts";
import { openDb, SessionStore, WebSessionStore } from "../../src/store/db.ts";
import { RunStore } from "../../src/store/runs.ts";
import { ApprovalRecordStore } from "../../src/store/approvals.ts";
import { recordUsage } from "../../src/store/usage.ts";
import { UndoStore } from "../../src/undo/store.ts";
import { handleActivityApi, type ActivityDeps } from "../../src/web/activity.ts";
import { WebServer } from "../../src/web/server.ts";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };

const webCfg = (): WebConfig => ({
  enabled: true,
  listen: "127.0.0.1:0",
  hostname: "127.0.0.1",
  port: 0,
  trustedLan: [],
  trustedProxies: [],
  hosts: [],
  credentials: { user: "alice", password: "pw" },
});

interface Harness {
  server: WebServer;
  cookie: string;
  db: ReturnType<typeof openDb>;
  runs: RunStore;
  approvalRecords: ApprovalRecordStore;
  undo: UndoStore;
  dir: string;
  pending: PendingApproval[];
  answers: { id: string; choice: ApprovalChoice }[];
  stopped: string[];
  stopText: string;
  pinnedChanges: number;
  setNow: (ms: number) => void;
}

async function setup(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "rho-activity-api-"));
  const db = openDb(join(dir, "rho.db"));
  const webSessions = new WebSessionStore(db);
  const runs = new RunStore(db, { now: () => NOW });
  const approvalRecords = new ApprovalRecordStore(db);
  const undo = new UndoStore(join(dir, "undo"), { now: () => NOW });
  const pending: PendingApproval[] = [];
  const answers: { id: string; choice: ApprovalChoice }[] = [];
  const stopped: string[] = [];
  let clock = NOW;
  const harness: Harness = {
    server: undefined as unknown as WebServer,
    cookie: "",
    db, runs, approvalRecords, undo, dir, pending, answers, stopped,
    stopText: "Stopped.",
    pinnedChanges: 0,
    setNow: (ms: number) => { clock = ms; },
  };
  const deps: ActivityDeps = {
    runs,
    approvals: approvalRecords,
    undo,
    pendingAll: () => pending,
    answerById: async (id, choice) => { answers.push({ id, choice }); return id === "a1"; },
    stopRun: async (runId) => {
      if (runs.get(runId)?.status !== "running") return undefined;
      stopped.push(runId);
      return harness.stopText;
    },
    sessionFile: (sessionId) => (sessionId === "s1" ? join(dir, "s1.jsonl") : undefined),
    now: () => clock,
    onPinnedChanged: () => { harness.pinnedChanges++; },
  };
  const store = new SessionStore(db);
  store.create({ id: "s1", platform: "web", attachedPlace: "web:web", attachedTitle: "web", reportPlace: "web:web", reportTitle: "web", now: NOW });
  store.setFile("s1", join(dir, "s1.jsonl"));

  const server = new WebServer({
    web: webCfg(),
    sessions: webSessions,
    log: quiet,
    onApi: async (ctx) => handleActivityApi(ctx, deps),
  });
  server.start();
  harness.server = server;
  const login = await fetch(`${server.url}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: server.url },
    body: JSON.stringify({ username: "alice", password: "pw" }),
  });
  harness.cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  return harness;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function harness(): Promise<Harness> {
  const h = await setup();
  cleanups.push(async () => {
    await h.server.stop();
    h.db.close();
    rmSync(h.dir, { recursive: true, force: true });
  });
  return h;
}

const authed = (h: Harness, path: string, init: RequestInit = {}) =>
  fetch(`${h.server.url}${path}`, { ...init, headers: { Cookie: h.cookie, Origin: h.server.url, "Content-Type": "application/json", ...(init.headers ?? {}) } });

describe("Activity API auth", () => {
  test("every Activity route refuses an unauthenticated request", async () => {
    const h = await harness();
    const routes: [string, string][] = [
      ["GET", "/api/activity"],
      ["GET", "/api/activity/pinned"],
      ["GET", "/api/activity/runs/r1"],
      ["POST", "/api/activity/runs/r1/stop"],
      ["POST", "/api/activity/runs/r1/dismiss-skipped"],
      ["POST", "/api/activity/runs/r1/dismiss-error"],
      ["POST", "/api/activity/errors/dismiss-all"],
      ["POST", "/api/activity/approvals/a1"],
      ["POST", "/api/activity/undo/u1"],
    ];
    for (const [method, path] of routes) {
      const res = await fetch(`${h.server.url}${path}`, { method, headers: { Origin: h.server.url }, body: method === "POST" ? "{}" : undefined });
      expect(res.status).toBe(401);
    }
  });
});

describe("Activity API", () => {
  test("lists run records newest first with usage and approval counts, and filters by kind, place and entry", async () => {
    const h = await harness();
    h.runs.start({ id: "r1", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 2000 });
    h.runs.finish("r1", { status: "done", turns: 2, replyHead: "hello" });
    h.runs.start({ id: "r2", kind: "cron", trigger: "cron", place: "discord:dm", cronEntryId: "e1", startedAt: NOW - 1000 });
    h.runs.finish("r2", { status: "done" });
    recordUsage(h.db, { at: NOW, provider: "p", model: "m", source: "attached", runId: "r1", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.25 });
    h.approvalRecords.add({ runId: "r1", place: "web:web", at: NOW, tool: "bash", detail: "rm", outcome: "denied by the owner", decidedBy: "owner" });

    const all = (await (await authed(h, "/api/activity")).json()) as { runs: Record<string, unknown>[] };
    expect(all.runs.map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(all.runs[1]).toMatchObject({ tokens: 120, cost: 0.25, calls: 1, approvals: 1, skippedCount: 0 });

    expect(((await (await authed(h, "/api/activity?kind=chat")).json()) as { runs: { id: string }[] }).runs.map((r) => r.id)).toEqual(["r1"]);
    expect(((await (await authed(h, "/api/activity?entry=e1")).json()) as { runs: { id: string }[] }).runs.map((r) => r.id)).toEqual(["r2"]);
    expect(((await (await authed(h, "/api/activity?place=discord:dm")).json()) as { runs: { id: string }[] }).runs.map((r) => r.id)).toEqual(["r2"]);
    expect((await authed(h, "/api/activity?kind=nope")).status).toBe(400);
    expect((await authed(h, "/api/activity?limit=0")).status).toBe(400);
    expect((await authed(h, "/api/activity?before=x")).status).toBe(400);
  });

  test("pinned exposes running runs, pending approvals and recent un-dismissed skipped steps", async () => {
    const h = await harness();
    h.runs.start({ id: "live", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 500 });
    h.runs.start({ id: "skip", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 1000 });
    h.runs.finish("skip", { status: "done", skipped: [{ tool: "bash", detail: "rm -rf build" }] });
    h.pending.push({ id: "a1", place: "web:web", tool: "bash", detail: "rm -rf build", reasons: ["deletes"], choices: ["once", "deny"] });

    const data = (await (await authed(h, "/api/activity/pinned")).json()) as {
      running: { id: string }[];
      waiting: { approvals: PendingApproval[]; skipped: { id: string }[] };
    };
    expect(data.running.map((r) => r.id)).toEqual(["live"]);
    expect(data.waiting.approvals[0]).toMatchObject({ id: "a1", place: "web:web" });
    expect(data.waiting.skipped.map((r) => r.id)).toEqual(["skip"]);

    expect((await authed(h, "/api/activity/runs/skip/dismiss-skipped", { method: "POST", body: "{}" })).status).toBe(200);
    const after = (await (await authed(h, "/api/activity/pinned")).json()) as { waiting: { skipped: { id: string }[] } };
    expect(after.waiting.skipped).toEqual([]);
  });

  test("run detail returns approvals, undo records with their revertability, tool calls and the session id", async () => {
    const h = await harness();
    h.runs.start({ id: "r1", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 5000 });
    h.runs.finish("r1", { status: "done", endedAt: NOW, replyHead: "done" });
    h.approvalRecords.add({ runId: "r1", sessionId: "s1", place: "web:web", at: NOW - 4000, tool: "write", detail: "notes.md", outcome: "allowed once", decidedBy: "owner" });

    const target = join(h.dir, "notes.md");
    h.undo.take({ path: target, runId: "r1", sessionId: "s1" });
    writeFileSync(target, "after");
    const id = h.undo.list()[0]!.id;
    h.undo.complete(id, true);
    writeFileSync(target, "changed later");

    writeFileSync(join(h.dir, "s1.jsonl"), [
      JSON.stringify({ type: "message", timestamp: new Date(NOW - 4500).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } }] } }),
      JSON.stringify({ type: "message", timestamp: new Date(NOW - 4400).toISOString(), message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "notes.md" }] } }),
      JSON.stringify({ type: "message", timestamp: new Date(NOW - 50000).toISOString(), message: { role: "assistant", content: [{ type: "toolCall", id: "old", name: "read", arguments: {} }] } }),
    ].join("\n"));

    const data = (await (await authed(h, "/api/activity/runs/r1")).json()) as {
      run: { id: string; replyHead: string };
      approvals: { tool: string; decidedBy: string }[];
      undo: { id: string; revertable: boolean; why?: string }[];
      tools: { tool: string; argsHead: string; resultHead?: string }[];
      sessionId: string;
      canStop: boolean;
    };
    expect(data.run).toMatchObject({ id: "r1", replyHead: "done" });
    expect(data.approvals[0]).toMatchObject({ tool: "write", decidedBy: "owner" });
    expect(data.undo[0]).toMatchObject({ id, revertable: false });
    expect(data.undo[0]!.why).toContain("changed since that write");
    // Only the call inside the run's window is listed.
    expect(data.tools).toEqual([{ tool: "bash", argsHead: "{\"command\":\"ls\"}", resultHead: "notes.md" }]);
    expect(data.sessionId).toBe("s1");
    expect(data.canStop).toBe(false);
  });

  test("stop, approval answers, force undo and unknown ids", async () => {
    const h = await harness();
    h.runs.start({ id: "live", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 100 });

    const stopped = await authed(h, "/api/activity/runs/live/stop", { method: "POST", body: "{}" });
    expect(stopped.status).toBe(200);
    expect(await stopped.json()).toEqual({ ok: true, text: "Stopped." });
    expect(h.stopped).toEqual(["live"]);
    // The run loop writes the stopped status when the abort settles; then stopping again is refused.
    h.runs.finish("live", { status: "stopped" });
    const again = await authed(h, "/api/activity/runs/live/stop", { method: "POST", body: "{}" });
    expect(again.status).toBe(404);
    expect(((await again.json()) as { error: string }).error).toContain("No running run");

    const answered = await authed(h, "/api/activity/approvals/a1", { method: "POST", body: JSON.stringify({ choice: "deny" }) });
    expect(await answered.json()).toEqual({ ok: true });
    expect(h.answers).toEqual([{ id: "a1", choice: "deny" }]);
    expect((await authed(h, "/api/activity/approvals/a1", { method: "POST", body: JSON.stringify({ choice: "maybe" }) })).status).toBe(400);
    expect((await authed(h, "/api/activity/approvals/nope", { method: "POST", body: JSON.stringify({ choice: "once" }) })).status).toBe(404);

    const target = join(h.dir, "undo.txt");
    writeFileSync(target, "before");
    h.undo.take({ path: target, runId: "live" });
    writeFileSync(target, "after");
    const id = h.undo.list()[0]!.id;
    h.undo.complete(id, true);
    writeFileSync(target, "later");
    const refused = (await (await authed(h, `/api/activity/undo/${id}`, { method: "POST", body: "{}" })).json()) as { ok: boolean; text: string };
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain("Not reverted");
    expect(refused.text).toContain("force");
    const forced = (await (await authed(h, `/api/activity/undo/${id}`, { method: "POST", body: JSON.stringify({ force: true }) })).json()) as { ok: boolean; text: string };
    expect(forced.ok).toBe(true);
    expect(forced.text).toContain("Restored");

    expect((await authed(h, "/api/activity/runs/nope")).status).toBe(404);
    expect((await authed(h, "/api/activity/runs/nope/dismiss-skipped", { method: "POST", body: "{}" })).status).toBe(404);
  });

  test("pinned lists background errors without failed chat runs; dismiss-error and dismiss-all manage them", async () => {
    const h = await harness();
    h.runs.start({ id: "chat-fail", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 3000 });
    h.runs.finish("chat-fail", { status: "failed", replyHead: "owner saw it" });
    h.runs.start({ id: "cron-fail", kind: "cron", trigger: "cron", place: "discord:dm", cronEntryId: "e1", startedAt: NOW - 2000 });
    h.runs.finish("cron-fail", { status: "failed", replyHead: "cron timed out" });
    h.runs.start({ id: "int-1", kind: "chat", trigger: "message", sessionId: "s1", place: "web:web", startedAt: NOW - 1000 });
    h.runs.markInterrupted(NOW - 900);
    h.runs.markNotResumed({ sessionId: "s1" }, "was interrupted twice and was not resumed");

    const pinned = (await (await authed(h, "/api/activity/pinned")).json()) as {
      errors: { id: string; replyHead: string }[];
    };
    expect(pinned.errors.map((r) => r.id)).toEqual(["int-1", "cron-fail"]);

    expect((await authed(h, "/api/activity/runs/cron-fail/dismiss-error", { method: "GET" })).status).toBe(405);
    expect((await authed(h, "/api/activity/runs/missing/dismiss-error", { method: "POST", body: "{}" })).status).toBe(404);
    expect(h.pinnedChanges).toBe(0);

    const dismissOne = await authed(h, "/api/activity/runs/cron-fail/dismiss-error", { method: "POST", body: "{}" });
    expect(dismissOne.status).toBe(200);
    expect(await dismissOne.json()).toEqual({ ok: true });
    expect(h.pinnedChanges).toBe(1);

    const afterOne = (await (await authed(h, "/api/activity/pinned")).json()) as { errors: { id: string }[] };
    expect(afterOne.errors.map((r) => r.id)).toEqual(["int-1"]);

    // A failure the page did not show yet (it failed after the list was drawn) stays visible.
    h.runs.start({ id: "newer-fail", kind: "job", trigger: "cron", cronEntryId: "e2", startedAt: NOW - 500 });
    h.runs.finish("newer-fail", { status: "failed", replyHead: "newer boom" });

    expect((await authed(h, "/api/activity/errors/dismiss-all", { method: "GET" })).status).toBe(405);
    expect((await authed(h, "/api/activity/errors/dismiss-all", { method: "POST", body: "{}" })).status).toBe(400);
    const dismissAll = await authed(h, "/api/activity/errors/dismiss-all", { method: "POST", body: JSON.stringify({ ids: ["int-1"] }) });
    expect(dismissAll.status).toBe(200);
    expect(await dismissAll.json()).toEqual({ ok: true, dismissed: 1 });
    expect(h.pinnedChanges).toBe(2);

    const afterAll = (await (await authed(h, "/api/activity/pinned")).json()) as { errors: { id: string }[] };
    expect(afterAll.errors.map((r) => r.id)).toEqual(["newer-fail"]);
  });
});
