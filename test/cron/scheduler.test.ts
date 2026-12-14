import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Scheduler, type CronTarget, type RunTaskOptions, type SchedulerWatch, type TaskOutcome } from "../../src/cron/scheduler.ts";
import { WatchStore } from "../../src/cron/watch/store.ts";
import { itemHash } from "../../src/cron/watch/items.ts";
import type { GateResult } from "../../src/cron/watch/gate.ts";
import type { TriageResult } from "../../src/cron/watch/triage.ts";
import { CronStore, SILENT_PLACE, type CronEntry, type CronTrigger } from "../../src/cron/store.ts";
import { RunInterruptedError } from "../../src/gateway/router-core.ts";
import { openDb } from "../../src/store/db.ts";
import { RunStore } from "../../src/store/runs.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const TZ = "UTC";
const NOW = new Date("2026-11-20T09:00:00Z");

let dir: string;
let db: ReturnType<typeof openDb>;
let store: CronStore;
let posts: { place: string; text: string; triggerId: string }[];
let taskCalls: { entry: CronEntry; trigger: CronTrigger }[];
let target: CronTarget;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-sched-"));
  db = openDb(join(dir, "rho.db"));
  store = new CronStore(db);
  posts = [];
  taskCalls = [];
  target = { post: async (place, text, triggerId) => { posts.push({ place, text, triggerId }); return [`m-${posts.length}`]; } };
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function scheduler(o: { reply?: (e: CronEntry) => string; now?: Date; runTask?: (e: CronEntry, t: CronTrigger, opts?: RunTaskOptions) => Promise<TaskOutcome>; autoResume?: boolean; watch?: SchedulerWatch; runs?: RunStore } = {}) {
  return new Scheduler({
    store, target, dataDir: dir, workspace: dir, hiddenEnv: [], timeZone: TZ, log: quiet,
    ...(o.autoResume === undefined ? {} : { autoResume: o.autoResume }),
    ...(o.watch ? { watch: o.watch } : {}),
    ...(o.runs ? { runs: o.runs } : {}),
    now: () => o.now ?? NOW,
    runTask: o.runTask ?? (async (e) => { taskCalls.push({ entry: e, trigger: {} as CronTrigger }); return o.reply?.(e) ?? "the reply"; }),
  });
}

const entry = (over: Partial<Omit<CronEntry, "id" | "createdAt" | "nextAt">> & { nextAt?: Date } = {}) => {
  const { nextAt, ...rest } = over;
  const e = store.add({
    kind: "task", body: "summarise", schedule: { kind: "cron", expr: "0 9 * * *" },
    place: "discord:dm-1", preGrants: [], paused: false, timeoutSeconds: 300, now: NOW, timeZone: TZ, ...rest,
  });
  if (nextAt) store.update(e.id, { nextAt });
  return store.get(e.id)!;
};

describe("a due task", () => {
  test("runs once and records done with its reply", async () => {
    const e = entry({ nextAt: NOW });
    const s = scheduler({ reply: () => "all quiet" });
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(taskCalls).toHaveLength(1);
    const [t] = store.history({ entryId: e.id });
    expect(t).toMatchObject({ status: "done", output: "all quiet", messageIds: ["m-1"] });
    expect(posts).toEqual([{ place: "discord:dm-1", text: "all quiet", triggerId: t!.id }]);
    expect(store.due(NOW)).toEqual([]);     // the claim advanced it
  });

  test("a task that throws records failed, posts the reason, and the scheduler keeps going", async () => {
    const e = entry({ nextAt: NOW });
    const s = scheduler({ runTask: async () => { throw new Error("model exploded"); } });
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    const [t] = store.history({ entryId: e.id });
    expect(t!.status).toBe("failed");
    expect(t!.output).toContain("model exploded");
    expect(posts[0]!.text).toContain("⚠️ cron: model exploded");
    // Still usable for the next entry: a fresh scheduler whose task succeeds.
    const e2 = entry({ nextAt: NOW, body: "second" });
    const ok = scheduler();
    await ok.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(store.history({ entryId: e2.id })[0]!.status).toBe("done");
  });

  test("two ticks in a row do not run the same entry twice", async () => {
    entry({ nextAt: NOW });
    let calls = 0;
    const s = scheduler({ runTask: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); return "x"; } });
    await Promise.all([s.tick(), s.tick()]);
    await new Promise((r) => setTimeout(r, 40));
    expect(calls).toBe(1);
  });
});

describe("a job", () => {
  const script = (name: string, body: string) => {
    const p = join(dir, "cron", "scripts", name);
    mkdirSync(join(dir, "cron", "scripts"), { recursive: true });
    writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    return name;
  };

  test("silent posts nothing and records done", async () => {
    const e = entry({ kind: "job", body: script("quiet.sh", "true"), nextAt: NOW });
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(posts).toEqual([]);
    const [t] = store.history({ entryId: e.id });
    expect(t!.status).toBe("done");
    expect(t!.output).toBe("");
  });

  test("output is posted", async () => {
    const e = entry({ kind: "job", body: script("say.sh", "echo 'the disk is 90% full'"), nextAt: NOW });
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(posts[0]!.text).toBe("the disk is 90% full");
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "done", messageIds: ["m-1"] });
  });

  test("a job trigger gets an Activity row with its output head", async () => {
    const e = entry({ kind: "job", body: script("row.sh", "echo 'the disk is 90% full'"), nextAt: NOW });
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    const s = scheduler({ runs });
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    const [run] = runs.list();
    expect(run).toMatchObject({
      kind: "job", cronEntryId: e.id, place: "discord:dm-1", trigger: "cron",
      status: "done", replyHead: "the disk is 90% full", sessionId: null, turns: null,
    });
  });

  test("a failure posts the notice and records failed", async () => {
    const e = entry({ kind: "job", body: script("bad.sh", "echo 'boom' >&2; exit 2"), nextAt: NOW });
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(posts[0]!.text).toContain("job exited 2");
    expect(store.history({ entryId: e.id })[0]!.status).toBe("failed");
  });

  test("a missing script is a failure", async () => {
    const e = entry({ kind: "job", body: "nope.sh", nextAt: NOW });
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(posts[0]!.text).toContain("script not found");
    expect(store.history({ entryId: e.id })[0]!.status).toBe("failed");
  });
});

describe("missed and one-off entries", () => {
  test("a one-off with a past time fires once and then has no next", async () => {
    const e = entry({ schedule: { kind: "once", at: new Date("2026-11-20T08:00:00Z") } });
    expect(e.nextAt?.toISOString()).toBe("2026-11-20T08:00:00.000Z");
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(store.history({ entryId: e.id })[0]!.status).toBe("done");
    expect(store.get(e.id)?.nextAt).toBeUndefined();
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(store.history({ entryId: e.id })).toHaveLength(1);
  });

  test("a repeating entry that missed its time records a skip and schedules the next", async () => {
    // next time was 09:00, and now is hours later: the tick interval says we were away.
    const e = entry({ nextAt: new Date("2026-11-20T06:00:00Z") });
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    const [t] = store.history({ entryId: e.id });
    expect(t!.status).toBe("skipped");
    expect(t!.output).toContain("missed");
    expect(store.get(e.id)?.nextAt?.toISOString()).toBe("2026-11-21T09:00:00.000Z");
    expect(posts).toEqual([]);
  });

  test("paused entries are not run; resuming and nudging runs them", async () => {
    const e = entry({ nextAt: NOW, paused: true });
    const s = scheduler();
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(taskCalls).toEqual([]);
    store.update(e.id, { paused: false });
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(taskCalls).toHaveLength(1);
  });
});

describe("lifecycle", () => {
  test("start recovers a leftover trigger as interrupted", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z") });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });
    const s = scheduler();
    s.start();
    await s.stop();
    expect(store.history({ entryId: e.id })[0]!.status).toBe("interrupted");
  });

  test("stop waits for an in-flight task and leaves its trigger consistent", async () => {
    entry({ nextAt: NOW });
    let done = false;
    const s = scheduler({
      runTask: async () => { await new Promise((r) => setTimeout(r, 30)); done = true; return "finished"; },
    });
    s.start();
    await s.tick();
    await s.stop();
    expect(done).toBe(true);
    expect(store.history().every((t) => t.status !== "running" && t.status !== "claimed")).toBe(true);
  });

  test("a task's run gets the entry's pre-grants", async () => {
    const e = entry({ nextAt: NOW, preGrants: ["Bash(rm -rf*)"], body: "clean up" });
    const seen: CronEntry[] = [];
    const s = scheduler({ runTask: async (entry) => { seen.push(entry); return "ok"; } });
    await s.tick();
    await new Promise((r) => setTimeout(r, 10));
    expect(seen[0]!.preGrants).toEqual(["Bash(rm -rf*)"]);
    expect(e.preGrants).toEqual(["Bash(rm -rf*)"]);
  });
});

describe("a tick that is merely late", () => {
  test("an entry two seconds late still runs", async () => {
    // 09:00 entry, tick at 09:00:02: more than the 1 s interval late, but the next firing is a day away.
    // The entry is due at 09:00 (set explicitly: add() would schedule the next one after its `now`).
    const e = store.add({
      kind: "task", body: "on time", schedule: { kind: "cron", expr: "0 9 * * *" }, place: "discord:dm-1",
      preGrants: [], paused: false, timeoutSeconds: 10, now: new Date("2026-11-20T08:00:00Z"), timeZone: TZ,
    });
    store.update(e.id, { nextAt: new Date("2026-11-20T09:00:00Z") });
    let ran = 0;
    const s = new Scheduler({
      store, target, dataDir: dir, workspace: dir, hiddenEnv: [], timeZone: TZ, log: quiet, everyMs: 1000,
      now: () => new Date("2026-11-20T09:00:02Z"),
      runTask: async () => { ran++; return "done"; },
    });
    // The entry's stored next time is the 09:00 firing; the tick that sees it is two seconds late.
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(ran).toBe(1);
    expect(store.history({ entryId: e.id })[0]!.status).toBe("done");
  });

  test("an entry whose next firing also passed is a skip", async () => {
    // An every-minute entry last due at 09:00, with the tick at 09:05: 09:01..09:05 all came and went.
    const e = store.add({
      kind: "task", body: "minutely", schedule: { kind: "cron", expr: "* * * * *" }, place: "discord:dm-1",
      preGrants: [], paused: false, timeoutSeconds: 10, now: new Date("2026-11-20T08:59:00Z"), timeZone: TZ,
    });
    store.update(e.id, { nextAt: new Date("2026-11-20T09:00:00Z") });
    const s = new Scheduler({
      store, target, dataDir: dir, workspace: dir, hiddenEnv: [], timeZone: TZ, log: quiet, everyMs: 30_000,
      now: () => new Date("2026-11-20T09:05:00Z"),
      runTask: async () => "done",
    });
    await s.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(store.history({ entryId: e.id })[0]!.status).toBe("skipped");
  });
});

describe("a firing whose previous run is still going", () => {
  test("is recorded as skipped for that reason, not as a missed downtime", async () => {
    // An every-minute entry with a task that is still running when the next firing arrives.
    const e = store.add({
      kind: "task", body: "slow", schedule: { kind: "cron", expr: "* * * * *" }, place: "discord:dm-1",
      preGrants: [], paused: false, timeoutSeconds: 10, now: new Date("2026-11-20T08:59:00Z"), timeZone: TZ,
    });
    store.update(e.id, { nextAt: new Date("2026-11-20T09:00:00Z") });
    let clock = new Date("2026-11-20T09:00:00Z");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = new Scheduler({
      store, target, dataDir: dir, workspace: dir, hiddenEnv: [], timeZone: TZ, log: quiet, everyMs: 1000,
      now: () => clock,
      runTask: async () => { await gate; return "done"; },
    });
    await s.tick();                        // claims 09:00 and starts the run
    await new Promise((r) => setTimeout(r, 20));
    clock = new Date("2026-11-20T09:01:00Z");
    await s.tick();                        // the next firing arrives while the first still runs
    await new Promise((r) => setTimeout(r, 20));
    const statuses = store.history({ entryId: e.id }).map((t) => `${t.status}:${t.output}`);
    expect(statuses.some((x) => x.startsWith("skipped:the previous run was still going"))).toBe(true);
    expect(statuses.some((x) => x.includes("missed while rho was not running"))).toBe(false);
    release();
  });
});

describe("silent tasks and skipped outcomes", () => {
  test("a silent task posts nothing on success or failure and stores output in history", async () => {
    const e1 = entry({ place: SILENT_PLACE, nextAt: NOW, role: "memory", upkeep: true });
    const s1 = scheduler({ reply: () => "condensed 2 lines" });
    await s1.tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(posts).toEqual([]);
    expect(store.history({ entryId: e1.id })[0]).toMatchObject({ status: "done", output: "condensed 2 lines", messageIds: [] });

    const e2 = entry({ place: SILENT_PLACE, nextAt: NOW, body: "fail silently" });
    const s2 = scheduler({ runTask: async () => { throw new Error("boom"); } });
    await s2.tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(posts).toEqual([]);
    expect(store.history({ entryId: e2.id })[0]).toMatchObject({ status: "failed", output: "boom" });
  });

  test("runTask returning { skipped } records skipped and posts nothing", async () => {
    const e = entry({ place: SILENT_PLACE, nextAt: NOW });
    const s = scheduler({ runTask: async () => ({ skipped: "no new messages" }) });
    await s.tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(posts).toEqual([]);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "skipped", output: "no new messages" });
  });
});

describe("v6 Part 2: cron trigger recovery after restart", () => {
  test("a leftover claimed trigger fires once again on start without shifting nextAt", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z") });
    store.claim(e, e.nextAt!, NOW, TZ);
    const nextAfterClaim = store.get(e.id)!.nextAt!.toISOString();
    const calls: { resume: boolean | undefined }[] = [];
    const s = scheduler({
      runTask: async (_e, _t, opts) => {
        calls.push({ resume: opts?.resume });
        return "ran after restart";
      },
    });
    s.start();
    await s.stop();

    expect(calls).toEqual([{ resume: false }]);
    expect(store.get(e.id)!.nextAt!.toISOString()).toBe(nextAfterClaim);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "done", output: "ran after restart" });
    expect(posts.some((p) => p.text === "ran after restart")).toBe(true);
  });

  test("a leftover running task with a session file repairs dangling tool calls, resumes with opts.resume=true, and cleans up the session file on completion", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z"), name: "Nightly check" });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });

    const sm = SessionManager.create(dir, dir);
    const file = sm.getSessionFile()!;
    sm.appendMessage({ role: "user", content: "summarise", timestamp: 1 });
    sm.appendMessage({
      role: "assistant",
      content: [{ type: "toolCall", id: "cron-tc-1", name: "read", arguments: { path: "README.md" } }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "claude",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: 2,
    });
    store.setSessionFile(t.id, file);

    let sawResume = false;
    let sawRepaired = false;
    const s = scheduler({
      runTask: async (_e, trig, opts) => {
        sawResume = Boolean(opts?.resume);
        const ctx = SessionManager.open(trig.sessionFile!).buildSessionContext();
        sawRepaired = ctx.messages.some((m) => m.role === "toolResult" && (m as { toolCallId: string }).toolCallId === "cron-tc-1");
        return "cron resumed reply";
      },
    });
    s.start();
    await s.stop();

    expect(sawResume).toBe(true);
    expect(sawRepaired).toBe(true);
    expect(posts.some((p) => p.text.includes('Resuming cron task "Nightly check"'))).toBe(true);
    expect(posts.some((p) => p.text === "cron resumed reply")).toBe(true);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "done", output: "cron resumed reply" });
    expect(existsSync(file)).toBe(false);
  });

  test("with auto_resume off, a running task is recorded as interrupted and not resumed", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z"), name: "Off task" });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });
    const file = join(dir, "off.jsonl");
    writeFileSync(file, "");
    store.setSessionFile(t.id, file);

    let ran = false;
    const s = scheduler({ autoResume: false, runTask: async () => { ran = true; return "nope"; } });
    s.start();
    await s.stop();

    expect(ran).toBe(false);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "interrupted", output: "interrupted by a restart; [runs] auto_resume is off" });
    expect(existsSync(file)).toBe(false);
  });

  test("a running cron task interrupted twice trips the crash-loop guard and is not resumed", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z"), name: "Looping task" });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });
    const file = join(dir, "loop.jsonl");
    writeFileSync(file, "");
    store.setSessionFile(t.id, file);
    store.setResumeCount(t.id, 1);

    let ran = false;
    const s = scheduler({ runTask: async () => { ran = true; return "nope"; } });
    s.start();
    await s.stop();

    expect(ran).toBe(false);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "interrupted", output: "interrupted twice; not resumed" });
    expect(posts.some((p) => p.text.includes("interrupted twice and was not resumed"))).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  test("RunInterruptedError leaves a running trigger in running state and preserves its session file", async () => {
    const e = entry({ nextAt: NOW });
    const file = join(dir, "keep-me.jsonl");
    writeFileSync(file, "");
    const s = scheduler({
      runTask: async (_e, _t, opts) => {
        opts?.onSessionFile?.(file);
        throw new RunInterruptedError();
      },
    });
    await s.tick();
    await s.stop();

    const [t] = store.history({ entryId: e.id });
    expect(t!.status).toBe("running");
    expect(t!.sessionFile).toBe(file);
    expect(existsSync(file)).toBe(true);
    expect(posts).toEqual([]);
  });
});


describe("a watch", () => {
  let watch: WatchStore;
  beforeEach(() => { watch = new WatchStore(db); });

  const watchEntry = (gateBody = "echo a\necho b") => {
    const p = join(dir, "cron", "scripts", "gate.sh");
    mkdirSync(join(dir, "cron", "scripts"), { recursive: true });
    writeFileSync(p, `#!/usr/bin/env bash\n${gateBody}\n`, { mode: 0o755 });
    const e = store.add({
      kind: "watch", body: "", criteria: "anything important", name: "Mail",
      gate: { type: "script", script: "gate.sh" }, schedule: { kind: "cron", expr: "0 * * * *" },
      place: "discord:dm-1", preGrants: [], paused: false, timeoutSeconds: 10, role: "smol",
      now: NOW, timeZone: TZ,
    });
    watch.reset(e.id, NOW);
    return e;
  };
  const settle = () => new Promise((r) => setTimeout(r, 25));

  test("no new items records done with no output and posts nothing", async () => {
    const e = watchEntry("true");
    const s = scheduler({ watch: { store: watch, gate: async () => ({ ok: true, output: "" }), triage: async () => [] } });
    const res = s.runNow(e.id);
    expect(res.ok).toBe(true);
    await settle();
    expect(posts).toEqual([]);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "done", output: "" });
  });

  test("a check with new items gets an Activity row; one with none gets none", async () => {
    const e = watchEntry("true");
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    const gate = { output: "a" as string | null };
    const s = scheduler({
      runs,
      watch: {
        store: watch,
        gate: async () => (gate.output === null ? { ok: true, output: "" } : { ok: true, output: gate.output }),
        triage: async (_e, items) => items.map((item) => ({ item, important: true, summary: item })),
      },
    });
    s.runNow(e.id);
    await settle();
    const [run] = runs.list();
    expect(run).toMatchObject({ kind: "watch", cronEntryId: e.id, place: "discord:dm-1", status: "done", replyHead: "🔔 Watch Mail:\n- a" });

    // A second check sees nothing new: its trigger row is enough, Activity keeps only the first.
    gate.output = null;
    s.runNow(e.id);
    await settle();
    expect(runs.list()).toHaveLength(1);
  });

  test("a failing watch check gets an Activity row", async () => {
    const e = watchEntry();
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    const s = scheduler({
      runs,
      watch: { store: watch, gate: async () => ({ ok: false, error: "connection refused" }), triage: async () => [] },
    });
    s.runNow(e.id);
    await settle();
    expect(runs.list()[0]).toMatchObject({ kind: "watch", cronEntryId: e.id, status: "failed", replyHead: "connection refused" });
  });

  test("an important item posts one notice, is stored in history, and waits for the place", async () => {
    const e = watchEntry();
    const s = scheduler({
      watch: {
        store: watch,
        gate: async () => ({ ok: true, output: "a\nb" }),
        triage: async (_e, items) => items.map((item) => ({ item, important: item === "a", summary: item === "a" ? "the bank wrote" : "noise" })),
      },
    });
    s.runNow(e.id);
    await settle();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toBe("🔔 Watch Mail:\n- the bank wrote");
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "done", output: "🔔 Watch Mail:\n- the bank wrote", messageIds: ["m-1"] });
    expect(watch.history({ entryId: e.id }).map((r) => `${r.item}:${r.important ? "!" : "-"}`)).toEqual(["a:!", "b:-"]);
    expect(watch.takePending("discord:dm-1", NOW).map((r) => r.text)).toEqual(["a"]);
    expect(watch.state(e.id)?.lastNoticeAt).toEqual(NOW);
    // Seen now: a second check over the same items has nothing new.
    expect(watch.seen(e.id, ["a", "b"].map(itemHash)).size).toBe(2);
  });

  test("nothing important records the count and posts nothing", async () => {
    const e = watchEntry();
    const s = scheduler({
      watch: {
        store: watch,
        gate: async () => ({ ok: true, output: "a\nb" }),
        triage: async (_e, items) => items.map((item) => ({ item, important: false, summary: "noise" })),
      },
    });
    s.runNow(e.id);
    await settle();
    expect(posts).toEqual([]);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "done", output: "2 new, none important" });
    expect(watch.history({ entryId: e.id })).toHaveLength(2);
  });

  test("a gate failure notifies once, stays quiet, and recovery notifies once", async () => {
    const e = watchEntry();
    let result: GateResult = { ok: false, error: "connection refused" };
    const s = scheduler({ watch: { store: watch, gate: async () => result, triage: async () => [] } });
    s.runNow(e.id);
    await settle();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toBe("⚠️ Watch Mail: connection refused");
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "failed", output: "connection refused" });
    expect(watch.state(e.id)).toMatchObject({ gateOk: false, gateError: "connection refused" });

    s.runNow(e.id);
    await settle();
    expect(posts).toHaveLength(1);
    expect(store.history({ entryId: e.id })).toHaveLength(2);

    result = { ok: true, output: "" };
    s.runNow(e.id);
    await settle();
    expect(posts).toHaveLength(2);
    expect(posts[1]!.text).toBe("✅ Watch Mail is working again");
    expect(watch.state(e.id)?.gateOk).toBe(true);
  });

  test("a triage failure fails the trigger, marks nothing seen, and retries the same items", async () => {
    const e = watchEntry();
    let fail = true;
    const batches: string[][] = [];
    const s = scheduler({
      watch: {
        store: watch,
        gate: async () => ({ ok: true, output: "a\nb" }),
        triage: async (_e, items) => {
          batches.push([...items]);
          if (fail) throw new Error("model exploded");
          return items.map((item) => ({ item, important: false, summary: "noise" }));
        },
      },
    });
    s.runNow(e.id);
    await settle();
    const [failed] = store.history({ entryId: e.id });
    expect(failed).toMatchObject({ status: "failed", output: "model exploded" });
    expect(posts).toEqual([]);

    fail = false;
    s.runNow(e.id);
    await settle();
    expect(batches).toEqual([["a", "b"], ["a", "b"]]);
    expect(store.history({ entryId: e.id })[0]!.status).toBe("done");
  });

  test("more than 20 new items leave the rest for the next check", async () => {
    const e = watchEntry();
    const lines = Array.from({ length: 25 }, (_, i) => `item-${i + 1}`);
    const batches: number[] = [];
    const s = scheduler({
      watch: {
        store: watch,
        gate: async () => ({ ok: true, output: lines.join("\n") }),
        triage: async (_e, items) => {
          batches.push(items.length);
          return items.map((item) => ({ item, important: false, summary: "noise" } as TriageResult));
        },
      },
    });
    s.runNow(e.id);
    await settle();
    expect(batches).toEqual([20]);
    s.runNow(e.id);
    await settle();
    expect(batches).toEqual([20, 5]);
  });

  test("a watch trigger left by a restart is not resumed", async () => {
    const e = watchEntry();
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    let gateRan = false;
    const s = scheduler({ watch: { store: watch, gate: async () => { gateRan = true; return { ok: true, output: "" }; }, triage: async () => [] } });
    s.start();
    await s.stop();
    expect(gateRan).toBe(false);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ status: "interrupted" });
  });
});

describe("webhook triggers", () => {
  const webhookEntry = (over: Partial<Omit<CronEntry, "id" | "createdAt" | "nextAt">> = {}) =>
    entry({ schedule: { kind: "webhook" }, ...over });

  const waitUntil = async (pred: () => boolean, ms = 1000) => {
    const deadline = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > deadline) throw new Error("timed out waiting");
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  test("webhook triggers run one at a time in order", async () => {
    const e = webhookEntry();
    const events: string[] = [];
    const s = scheduler({
      runTask: async (_e, t) => {
        const label = t.payload ?? "null";
        events.push(`s:${label}`);
        await new Promise((r) => setTimeout(r, 15));
        events.push(`e:${label}`);
        return `ok:${label}`;
      },
    });
    const r1 = s.enqueueWebhook(e.id, "1");
    const r2 = s.enqueueWebhook(e.id, "2");
    const r3 = s.enqueueWebhook(e.id, "3");
    expect(r1).toMatchObject({ ok: true, queued: 0 });
    expect(r2).toMatchObject({ ok: true, queued: 0 });
    expect(r3).toMatchObject({ ok: true, queued: 1 });

    await waitUntil(() => events.length === 6);
    expect(events).toEqual(["s:1", "e:1", "s:2", "e:2", "s:3", "e:3"]);
    await s.stop();
  });

  test("queue cap: the 21st waiting gives 429", async () => {
    const e = webhookEntry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let started = 0;
    const s = scheduler({
      runTask: async () => {
        started++;
        if (started === 1) await gate;
        return "done";
      },
    });
    // First trigger starts running immediately; next 20 wait in the queue.
    const first = s.enqueueWebhook(e.id, "active");
    expect(first).toMatchObject({ ok: true, queued: 0 });
    for (let i = 0; i < 20; i++) {
      const r = s.enqueueWebhook(e.id, `w-${i}`);
      expect(r).toMatchObject({ ok: true, queued: i });
    }
    const overflow = s.enqueueWebhook(e.id, "too-many");
    expect(overflow).toEqual({ ok: false, status: 429, error: "webhook queue is full" });

    release();
    await waitUntil(() => store.history({ entryId: e.id, limit: 30 }).filter((t) => t.status === "done").length === 21);
    await s.stop();
  });

  test("recovery runs waiting webhook triggers in order and does not count resumes", async () => {
    const e = webhookEntry();
    const t1 = store.claimWebhook(e, new Date("2026-11-20T09:00:01Z"), "1", 20);
    const t2 = store.claimWebhook(e, new Date("2026-11-20T09:00:02Z"), "2", 20);
    const t3 = store.claimWebhook(e, new Date("2026-11-20T09:00:03Z"), "3", 20);
    expect(t1 !== "full" && t2 !== "full" && t3 !== "full").toBe(true);

    const events: string[] = [];
    const seenResumes: (number | undefined)[] = [];
    const s = scheduler({
      runTask: async (_e, t) => {
        seenResumes.push(t.resumeCount);
        events.push(`s:${t.payload}`);
        await new Promise((r) => setTimeout(r, 10));
        events.push(`e:${t.payload}`);
        return "ok";
      },
    });
    s.start();
    await waitUntil(() => events.length === 6);
    await s.stop();

    expect(events).toEqual(["s:1", "e:1", "s:2", "e:2", "s:3", "e:3"]);
    expect(seenResumes).toEqual([undefined, undefined, undefined]);
    for (const h of store.history({ entryId: e.id })) {
      expect(h.status).toBe("done");
      expect(h.resumeCount).toBeUndefined();
    }
  });

  test("recovery interrupts a running webhook job and does not re-run it", async () => {
    const p = join(dir, "cron", "scripts", "once.sh");
    mkdirSync(join(dir, "cron", "scripts"), { recursive: true });
    writeFileSync(p, "#!/usr/bin/env bash\necho ran\n", { mode: 0o755 });
    const e = webhookEntry({ kind: "job", body: "once.sh" });
    const t = store.claimWebhook(e, NOW, "payload", 20);
    if (t === "full") throw new Error("unexpected full");
    store.finish(t.id, { status: "running" });

    const s = scheduler();
    s.start();
    await s.stop();

    expect(posts).toEqual([]);
    expect(store.history({ entryId: e.id })[0]).toMatchObject({ id: t.id, status: "interrupted" });
  });

  test("paused entry: waiting triggers still run, new posts get 409", async () => {
    const e = webhookEntry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const ran: (string | null | undefined)[] = [];
    const s = scheduler({
      runTask: async (_e, t) => {
        if (t.payload === "first") await gate;
        ran.push(t.payload);
        return "ok";
      },
    });
    expect(s.enqueueWebhook(e.id, "first").ok).toBe(true);
    expect(s.enqueueWebhook(e.id, "second").ok).toBe(true);

    store.update(e.id, { paused: true });
    expect(s.enqueueWebhook(e.id, "rejected")).toEqual({ ok: false, status: 409, error: "paused" });

    release();
    await waitUntil(() => ran.length === 2);
    expect(ran).toEqual(["first", "second"]);
    await s.stop();
  });

  test("deleted entry: waiting triggers finish interrupted and pump does not throw", async () => {
    const e = webhookEntry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = scheduler({
      runTask: async (_e, t) => {
        if (t.payload === "first") await gate;
        return "ok";
      },
    });
    const t1 = s.enqueueWebhook(e.id, "first");
    const t2 = s.enqueueWebhook(e.id, "second");
    const t3 = s.enqueueWebhook(e.id, "third");
    expect(t1.ok && t2.ok && t3.ok).toBe(true);

    store.remove(e.id);
    release();
    await waitUntil(() => store.waiting(e.id).length === 0);
    await s.stop();

    const hist = store.history({ entryId: e.id });
    const byPayload = new Map(hist.map((h) => [h.payload, h]));
    expect(byPayload.get("first")?.status).toBe("done");
    expect(byPayload.get("second")).toMatchObject({ status: "interrupted", output: "entry deleted" });
    expect(byPayload.get("third")).toMatchObject({ status: "interrupted", output: "entry deleted" });
  });

  test("runNow on a webhook entry enqueues a manual trigger with payload null even while running", async () => {
    const e = webhookEntry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const payloads: (string | null | undefined)[] = [];
    const s = scheduler({
      runTask: async (_e, t) => {
        if (t.payload === "hook") await gate;
        payloads.push(t.payload);
        return "ok";
      },
    });
    expect(s.enqueueWebhook(e.id, "hook").ok).toBe(true);
    const manual = s.runNow(e.id);
    expect(manual.ok).toBe(true);

    release();
    await waitUntil(() => payloads.length === 2);
    expect(payloads).toEqual(["hook", null]);
    await s.stop();
  });

  test("switch timed->webhook mid-run: running finishes, then queued posts run behind it", async () => {
    const e = entry({ nextAt: NOW });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const payloads: (string | null | undefined)[] = [];
    const s = scheduler({
      runTask: async (_e, t) => {
        if ((t.payload ?? null) === null) await gate;
        payloads.push(t.payload ?? null);
        return "ok";
      },
    });
    await s.tick();
    await waitUntil(() => store.history({ entryId: e.id }).some((t) => t.status === "running"));

    store.update(e.id, { schedule: { kind: "webhook" }, nextAt: undefined });
    const queued = s.enqueueWebhook(e.id, "after-switch");
    expect(queued).toMatchObject({ ok: true, queued: 0 });
    expect(payloads).toEqual([]);

    release();
    await waitUntil(() => payloads.length === 2);
    expect(payloads).toEqual([null, "after-switch"]);
    await s.stop();
  });

  test("webhook job receives payload on stdin, RHO_TRIGGER=webhook, and Activity trigger=webhook; manual runNow gets RHO_TRIGGER=manual", async () => {
    const p = join(dir, "cron", "scripts", "hook-job.sh");
    mkdirSync(join(dir, "cron", "scripts"), { recursive: true });
    writeFileSync(p, '#!/usr/bin/env bash\nin=$(cat)\necho "in=[$in] trig=[$RHO_TRIGGER]"\n', { mode: 0o755 });
    const e = webhookEntry({ kind: "job", body: "hook-job.sh" });
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    const s = scheduler({ runs });

    const r1 = s.enqueueWebhook(e.id, "push-data");
    expect(r1.ok).toBe(true);
    await waitUntil(() => store.history({ entryId: e.id }).some((t) => t.status === "done"));

    const r2 = s.runNow(e.id);
    expect(r2.ok).toBe(true);
    await waitUntil(() => store.history({ entryId: e.id }).filter((t) => t.status === "done").length === 2);
    await s.stop();

    expect(posts.map((x) => x.text)).toEqual([
      "in=[push-data] trig=[webhook]",
      "in=[] trig=[manual]",
    ]);
    const runTriggers = runs.list().map((r) => r.trigger);
    expect(runTriggers).toContain("webhook");
    expect(runTriggers).toContain("cron");
  });

  test("webhook watch runs through Scheduler with dedup and Activity trigger=webhook", async () => {
    const watch = new WatchStore(db);
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    const e = webhookEntry({ kind: "watch", body: "", criteria: "important", name: "HookWatch" });
    const s = scheduler({
      runs,
      watch: {
        store: watch,
        gate: async () => { throw new Error("gate should not run for webhook watch"); },
        triage: async (_e, items) => items.map((item) => ({ item, important: true, summary: `got: ${item}` })),
      },
    });
    expect(s.enqueueWebhook(e.id, "alert-1").ok).toBe(true);
    expect(s.enqueueWebhook(e.id, "alert-1").ok).toBe(true);
    await waitUntil(() => store.history({ entryId: e.id }).length === 2 && store.waiting(e.id).length === 0 && store.history({ entryId: e.id }).every((t) => t.status === "done" || t.status === "skipped"));
    await s.stop();

    const hist = store.history({ entryId: e.id });
    expect(hist.map((t) => t.status).sort()).toEqual(["done", "skipped"]);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.text).toBe("🔔 Watch HookWatch:\n- got: alert-1");
    expect(runs.list()).toHaveLength(1);
    expect(runs.list()[0]).toMatchObject({ kind: "watch", cronEntryId: e.id, trigger: "webhook", status: "done" });
  });
});

describe("not-resumed background error marking", () => {
  test("a claimed task trigger with resumeCount = 1 marks the entry's interrupted run row", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z"), name: "Claimed loop" });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.setResumeCount(t.id, 1);
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    runs.start({ id: "run-1", kind: "cron", trigger: "cron", cronEntryId: e.id, startedAt: NOW.getTime() - 1000 });
    runs.markInterrupted(NOW.getTime());

    const s = scheduler({ runs, runTask: async () => "nope" });
    s.start();
    await s.stop();

    expect(runs.get("run-1")).toMatchObject({
      notResumed: true,
      replyHead: "interrupted twice; not resumed",
    });
  });

  test("with auto_resume off, a running task marks the entry's interrupted run row", async () => {
    const e = entry({ nextAt: new Date("2026-11-20T10:00:00Z"), name: "Off task" });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    runs.start({ id: "run-1", kind: "cron", trigger: "cron", cronEntryId: e.id, startedAt: NOW.getTime() - 1000 });
    runs.markInterrupted(NOW.getTime());

    const s = scheduler({ autoResume: false, runs, runTask: async () => "nope" });
    s.start();
    await s.stop();

    expect(runs.get("run-1")).toMatchObject({
      notResumed: true,
      replyHead: "interrupted by a restart; [runs] auto_resume is off",
    });
  });

  test("a cut-off job run, which has no resume path, is marked not resumed", async () => {
    const e = entry({ kind: "job", body: "echo hi", nextAt: new Date("2026-11-20T10:00:00Z"), name: "Nightly job" });
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    runs.start({ id: "job-run", kind: "job", trigger: "cron", cronEntryId: e.id, startedAt: NOW.getTime() - 1000 });
    runs.markInterrupted(NOW.getTime());

    const s = scheduler({ runs, runTask: async () => "nope" });
    s.start();
    await s.stop();

    expect(runs.get("job-run")).toMatchObject({ notResumed: true, replyHead: "interrupted by a restart; not resumed" });
  });

  test("a watch trigger cut off is not marked not resumed", async () => {
    const watch = new WatchStore(db);
    const e = entry({ kind: "watch", body: "check", criteria: "important", nextAt: NOW, name: "Watch1" });
    store.claim(e, e.nextAt!, NOW, TZ);
    const runs = new RunStore(db, { now: () => NOW.getTime() });
    runs.start({ id: "watch-run", kind: "watch", trigger: "cron", cronEntryId: e.id, startedAt: NOW.getTime() - 1000 });
    runs.markInterrupted(NOW.getTime());

    const s = scheduler({
      runs,
      watch: { store: watch, gate: async () => ({ ok: true, output: "" }), triage: async () => [] },
    });
    s.start();
    await s.stop();

    expect(runs.get("watch-run")).toMatchObject({ notResumed: false });
    expect(runs.recentErrors(0)).toEqual([]);
  });
});
