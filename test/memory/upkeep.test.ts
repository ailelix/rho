import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuleFile } from "../../src/approval/rules.ts";
import { Approvals } from "../../src/approval/service.ts";
import type { loadConfig } from "../../src/config/load.ts";
import { Scheduler } from "../../src/cron/scheduler.ts";
import { CronStore, SILENT_PLACE } from "../../src/cron/store.ts";
import { nextAfter } from "../../src/cron/schedule.ts";
import { openAgent, type Agent } from "../../src/engine/agent.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import { ensureFiles, memoryPaths } from "../../src/memory/files.ts";
import { createNoteIndex, notesDir, RECALL_END, RECALL_HEAD } from "../../src/memory/notes.ts";
import { createSnapshots } from "../../src/memory/snapshot.ts";
import { ensureUpkeepEntry } from "../../src/cron/upkeep-entry.ts";
import { collectUpkeepMaterial, notesIndexText, UPKEEP_PROMPT, UPKEEP_PROMPT_V1, UPKEEP_PROMPT_V2, UPKEEP_SCHEDULE } from "../../src/memory/upkeep.ts";
import { ACTIVITY_RETENTION_MS, pruneActivity, RUN_RETENTION_MS } from "../../src/memory/upkeep-run.ts";
import { buildRouter } from "../../src/app/gateway.ts";
import { GrantStore, MetaStore, openDb } from "../../src/store/db.ts";
import { FakeAgent, memPlans, memSessions } from "../fakes.ts";
import { createFauxCore, fauxAssistantMessage, getCurrentTools } from "@earendil-works/pi-ai";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };

let dir: string;
let db: ReturnType<typeof openDb>;
let cronStore: CronStore;
let metaStore: MetaStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-upkeep-"));
  db = openDb(join(dir, "rho.db"));
  cronStore = new CronStore(db);
  metaStore = new MetaStore(db);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("ensureUpkeepEntry", () => {
  test("creates the built-in upkeep entry once and does not recreate it after delete", () => {
    const now = new Date("2026-11-27T01:00:00Z");
    const first = ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300 });
    expect(first).toBeDefined();
    expect(first!.kind).toBe("task");
    expect(first!.role).toBe("memory");
    expect(first!.upkeep).toBe(true);
    expect(first!.place).toBe(SILENT_PLACE);
    expect(first!.schedule).toEqual({ kind: "cron", expr: UPKEEP_SCHEDULE });
    expect(first!.body).toContain("until YYYY-MM-DD");
    expect(first!.nextAt?.toISOString()).toBe("2026-11-27T03:00:00.000Z");

    // Second startup does not duplicate.
    expect(ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300 })).toBeUndefined();
    expect(cronStore.list()).toHaveLength(1);

    // Deleting it stays deleted across restarts.
    cronStore.remove(first!.id);
    expect(cronStore.list()).toHaveLength(0);
    expect(ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300 })).toBeUndefined();
    expect(cronStore.list()).toHaveLength(0);
  });

  test("fires at 03:00 in the configured timezone", () => {
    const now = new Date("2026-11-27T07:00:00Z"); // 02:00 EST (UTC-5)
    const entry = ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "America/New_York", timeoutSeconds: 300 })!;
    expect(entry.nextAt?.toISOString()).toBe("2026-11-27T08:00:00.000Z"); // 03:00 EST
    const next = nextAfter(entry.schedule, "America/New_York", entry.nextAt!);
    expect(next?.toISOString()).toBe("2026-11-28T08:00:00.000Z");
  });

  test("upgrades a stored older built-in prompt, leaves an owner edit and the current body alone", () => {
    const now = new Date("2026-11-27T01:00:00Z");
    const first = ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300, log: quiet })!;
    expect(first.body).toBe(UPKEEP_PROMPT);

    // An install from before plan 04 still stores the v1 body: upgrade it once and log that.
    cronStore.update(first.id, { body: UPKEEP_PROMPT_V1 });
    const lines: string[] = [];
    const logger = { ...quiet, info: (m: string) => { lines.push(m); } };
    expect(ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300, log: logger })).toBeUndefined();
    expect(cronStore.get(first.id)!.body).toBe(UPKEEP_PROMPT);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("prompt");

    // Already current: untouched, no second log line.
    ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300, log: logger });
    expect(cronStore.get(first.id)!.body).toBe(UPKEEP_PROMPT);
    expect(lines).toHaveLength(1);

    // An install from v9 storing UPKEEP_PROMPT_V2 is upgraded to current.
    cronStore.update(first.id, { body: UPKEEP_PROMPT_V2 });
    ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300, log: logger });
    expect(cronStore.get(first.id)!.body).toBe(UPKEEP_PROMPT);
    expect(lines).toHaveLength(2);

    // An owner-edited body is left alone.
    cronStore.update(first.id, { body: "my own upkeep instructions" });
    ensureUpkeepEntry(cronStore, metaStore, { now, timeZone: "UTC", timeoutSeconds: 300, log: logger });
    expect(cronStore.get(first.id)!.body).toBe("my own upkeep instructions");
    expect(lines).toHaveLength(2);
  });

  test("UPKEEP_PROMPT mentions the notes directory", () => {
    expect(UPKEEP_PROMPT).toContain("notes directory");
  });
});

describe("notesIndexText", () => {
  test("lists slug, keywords, first fact and generic keywords", () => {
    const nDir = notesDir(dir);
    mkdirSync(nDir, { recursive: true });
    writeFileSync(join(nDir, "nas.md"), "---\nkeywords: [模型, 2080Ti]\n---\n# NAS\n(2026-11-02) 22G VRAM\n(2026-11-03) second fact\n");
    writeFileSync(join(nDir, "a.md"), "---\nkeywords: [模型, alpha]\n---\n# A\nfirst A\n");
    writeFileSync(join(nDir, "b.md"), "---\nkeywords: [模型, beta]\n---\n# B\nfirst B\n");
    const index = createNoteIndex(nDir, quiet);
    const txt = notesIndexText(index, 0.1);
    expect(txt.startsWith("<notes>")).toBe(true);
    expect(txt.endsWith("</notes>")).toBe(true);
    expect(txt).toContain("nas | 模型, 2080Ti | (2026-11-02) 22G VRAM");
    expect(txt).toContain("Generic keywords (recall nothing alone): 模型");
  });
});

describe("collectUpkeepMaterial", () => {
  const writeSession = (rel: string, lines: unknown[], mtime: Date) => {
    const path = join(dir, "sessions", rel);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    utimesSync(path, mtime, mtime);
  };

  test("filters individual messages by timestamp > since, skips tool calls/results, and sorts newest first", () => {
    const since = new Date("2026-11-26T03:00:00Z");
    writeSession("discord/old.jsonl", [
      { type: "message", timestamp: "2026-11-25T10:00:00Z", message: { role: "user", content: "old file msg" } },
    ], new Date("2026-11-25T10:00:00Z"));

    writeSession("discord/active.jsonl", [
      { type: "message", timestamp: "2026-11-26T02:00:00Z", message: { role: "user", content: "before last upkeep" } },
      { type: "message", timestamp: "2026-11-26T03:00:00Z", message: { role: "assistant", content: "exact boundary excluded" } },
      { type: "message", timestamp: "2026-11-26T04:00:00Z", message: { role: "user", content: "new owner message" } },
      {
        type: "message",
        timestamp: "2026-11-26T04:01:00Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "secret thought" },
            { type: "toolCall", id: "1", name: "bash", arguments: { command: "ls" } },
            { type: "text", text: "new rho reply" },
          ],
        },
      },
      { type: "message", timestamp: "2026-11-26T04:02:00Z", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "huge tool output" }] } },
    ], new Date("2026-11-26T04:05:00Z"));

    const mat = collectUpkeepMaterial({ root: dir, since });
    expect(mat.messageCount).toBe(2);
    expect(mat.truncated).toBe(false);
    expect(mat.text).toContain("new owner message");
    expect(mat.text).toContain("new rho reply");
    expect(mat.text).not.toContain("old file msg");
    expect(mat.text).not.toContain("before last upkeep");
    expect(mat.text).not.toContain("exact boundary excluded");
    expect(mat.text).not.toContain("huge tool output");
    expect(mat.text).not.toContain("secret thought");
    expect(mat.text.indexOf("new rho reply")).toBeLessThan(mat.text.indexOf("new owner message"));
  });

  test("caps material at maxChars and names the cap", () => {
    const since = new Date("2026-11-26T03:00:00Z");
    writeSession("tui/big.jsonl", [
      { type: "message", timestamp: "2026-11-26T05:00:00Z", message: { role: "user", content: "A".repeat(300) } },
      { type: "message", timestamp: "2026-11-26T06:00:00Z", message: { role: "user", content: "B".repeat(300) } },
    ], new Date("2026-11-26T06:00:00Z"));

    const mat = collectUpkeepMaterial({ root: dir, since, maxChars: 450 });
    expect(mat.truncated).toBe(true);
    expect(mat.text.length).toBeLessThanOrEqual(450);
    expect(mat.text).toContain("450");
    expect(mat.text).toContain("BBB");
    expect(mat.text).not.toContain("AAA");
  });

  test("strips recall blocks from user messages in upkeep material", () => {
    const since = new Date("2026-11-26T03:00:00Z");
    const block = `${RECALL_HEAD}\n<note id="nas" rev="12345678">\n2080Ti hidden-note-body\n</note>\n${RECALL_END}`;
    writeSession("tui/recalled.jsonl", [
      { type: "message", timestamp: "2026-11-26T05:00:00Z", message: { role: "user", content: `${block}\n\nhi` } },
    ], new Date("2026-11-26T05:00:00Z"));
    const mat = collectUpkeepMaterial({ root: dir, since });
    expect(mat.text).toContain("hi");
    expect(mat.text).not.toContain("hidden-note-body");
    expect(mat.text).not.toContain(RECALL_HEAD);
  });
});

describe("upkeep execution wiring", () => {
  test("upkeep skips LLM when no new messages exist, confines tools & writes, skips reflect, and edits MEMORY.md without prompting", async () => {
    const ws = join(dir, "ws");
    const agentDir = join(dir, "agent");
    mkdirSync(ws, { recursive: true });
    const memPaths = memoryPaths(agentDir);
    ensureFiles(memPaths);

    const approvals = new Approvals({
      config: { mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
      ruleFile: new RuleFile(join(dir, "rules.toml"), quiet),
      grants: new GrantStore(db),
      decider: { decide: async () => { throw new Error("never"); } },
      workspace: ws,
      home: "/home/o",
      protectedFiles: [],
      rhoPid: 4242,
      installPaths: { agentDir },
      agentExempt: Object.values(memPaths),
      agentExemptDirs: [notesDir(agentDir)],
      after: () => () => {},
      log: quiet,
    });

    const nDir = notesDir(agentDir);
    mkdirSync(nDir, { recursive: true });

    const memModel = { provider: "p", model: "memory-m" };
    const defaultModel = { provider: "p", model: "default-m" };
    let reflectCalls = 0;
    const promptsSeen: { model: string; text: string }[] = [];
    const checkResults: Record<string, boolean> = {};

    const cfg = {
      runs: { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer" },
      sessions: { idleDisposeMinutes: 30, compactAt: 0.7 },
      memory: { enabled: true, memoryBytes: 8192, userBytes: 4096, nudgeEveryTurns: 20, nudgeEveryMinutes: 0, idleRefreshMinutes: 5 },
      reflect: { maxChars: 12000, withheldResults: [], timeoutSeconds: 20 },
      approval: {},
    } as unknown as ReturnType<typeof loadConfig>;

    const router = buildRouter({
      cfg,
      runtime: {} as never,
      envFile: join(dir, ".env"),
      store: memSessions(),
      plans: memPlans(),
      commands: new CommandRegistry(),
      roles: new Map([["default", { primary: defaultModel, fallback: [] }], ["memory", { primary: memModel, fallback: [] }]]),
      defaultRole: { primary: defaultModel, fallback: [] },
      reflector: { review: async () => { reflectCalls++; return { kind: "ok" }; } },
      approvals,
      describeImages: async () => "",
      common: (() => ({ agentDir, envFile: join(dir, ".env"), workspace: ws, timezone: "UTC", runtime: {} as never, compactModel: defaultModel, hiddenEnv: [] })) as never,
      sessionDirFor: () => join(dir, "sessions"),
      toolsFor: () => [],
      cronOn: true,
      cronCtx: {} as never,
      cronStore,
      memPaths,
      memLimits: { memoryBytes: 8192, userBytes: 4096 },
      snapshotFor: () => createSnapshots({ paths: memPaths, limits: { memoryBytes: 8192, userBytes: 4096 }, log: quiet }),
      dataDir: dir,
      workspace: ws,
      home: "/home/o",
      installToolsFor: () => [],
      outgoingFor: () => undefined,
      openAgent: async (o) => {
        expect(o.upkeep).toBe(true);
        expect(o.customTools?.map((t) => t.name)).toEqual(["memory_search", "memory_status"]);
        const agent = new FakeAgent();
        agent.modelRef = `${o.model.provider}/${o.model.model}`;
        agent.script(async (a, text) => {
          promptsSeen.push({ model: a.modelRef, text });
          checkResults.mem = (await o.approval.check({ tool: "edit", input: { path: memPaths.memory, oldText: "", newText: "- note (2026-11-27)\n" } }, {})).allow;
          checkResults.noteOk = (await o.approval.check({ tool: "write", input: { path: join(nDir, "nas.md"), content: "---\nkeywords: [nas]\n---\n# NAS\n22G\n" } }, {})).allow;
          checkResults.noteBad = (await o.approval.check({ tool: "write", input: { path: join(nDir, "bad.md"), content: "# no keywords" } }, {})).allow;
          checkResults.ws = (await o.approval.check({ tool: "write", input: { path: join(ws, "other.txt"), content: "x" } }, {})).allow;
          checkResults.bash = (await o.approval.check({ tool: "bash", input: { command: "ls" } }, {})).allow;
          a.emit({ role: "assistant", content: [{ type: "text", text: "updated memory" }], stopReason: "stop" });
        });
        return agent as Agent;
      },
    });

    const entry = ensureUpkeepEntry(cronStore, metaStore, { now: new Date("2026-11-27T01:00:00Z"), timeZone: "UTC", timeoutSeconds: 300 })!;
    const posts: string[] = [];
    const sched = new Scheduler({
      store: cronStore,
      target: { post: async (_p, t) => { posts.push(t); return []; } },
      dataDir: dir,
      workspace: ws,
      timeZone: "UTC",
      hiddenEnv: [],
      log: quiet,
      now: () => new Date("2026-11-27T03:00:00Z"),
      runTask: async (e, trigger) => {
        const since = cronStore.lastSuccess(e.id) ?? new Date(trigger.at.getTime() - 24 * 60 * 60_000);
        const mat = collectUpkeepMaterial({ root: dir, since });
        if (mat.messageCount === 0) return { skipped: "no new messages" };
        return router.unattended({ platform: "tui", key: "tui", title: "terminal" }, `${e.body}\n\n${mat.text}`, e.preGrants, { primary: memModel, fallback: [] }, { upkeep: true });
      },
    });

    // 1. No messages yet -> skips LLM call completely.
    await sched.tick();
    await new Promise((r) => setTimeout(r, 15));
    expect(promptsSeen).toHaveLength(0);
    expect(cronStore.history({ entryId: entry.id })[0]!.status).toBe("skipped");

    // 2. Write a recent session message and run the next night -> uses memory role, runs edits, posts nothing, skips reflect.
    const sessFile = join(dir, "sessions", "tui", "s1.jsonl");
    mkdirSync(join(sessFile, ".."), { recursive: true });
    const msgAt = new Date("2026-11-27T14:00:00Z");
    writeFileSync(sessFile, JSON.stringify({ type: "message", timestamp: msgAt.toISOString(), message: { role: "user", content: "prefer bun over npm" } }) + "\n");
    utimesSync(sessFile, msgAt, msgAt);

    cronStore.update(entry.id, { nextAt: new Date("2026-11-28T03:00:00Z") });
    const sched2 = new Scheduler({
      store: cronStore,
      target: { post: async (_p, t) => { posts.push(t); return []; } },
      dataDir: dir,
      workspace: ws,
      timeZone: "UTC",
      hiddenEnv: [],
      log: quiet,
      now: () => new Date("2026-11-28T03:00:00Z"),
      runTask: async (e, trigger) => {
        const since = cronStore.lastSuccess(e.id) ?? new Date(trigger.at.getTime() - 24 * 60 * 60_000);
        const mat = collectUpkeepMaterial({ root: dir, since });
        if (mat.messageCount === 0) return { skipped: "no new messages" };
        return router.unattended({ platform: "tui", key: "tui", title: "terminal" }, `${e.body}\n\n${mat.text}`, e.preGrants, { primary: memModel, fallback: [] }, { upkeep: true });
      },
    });
    await sched2.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(promptsSeen).toHaveLength(1);
    expect(promptsSeen[0]!.model).toBe("p/memory-m");
    expect(promptsSeen[0]!.text).toContain("prefer bun over npm");
    expect(checkResults).toEqual({ mem: true, noteOk: true, noteBad: false, ws: false, bash: false });
    expect(reflectCalls).toBe(0);
    expect(posts).toEqual([]);
    expect(cronStore.history({ entryId: entry.id })[0]).toMatchObject({ status: "done", output: "updated memory" });

    // 3. Missed night: skip and next run still reaches back to lastSuccess (2026-11-28T03:00:00Z).
    expect(cronStore.lastSuccess(entry.id)?.toISOString()).toBe("2026-11-28T03:00:00.000Z");
  });

  test("openAgent with upkeep exposes only read, write, edit, and memory_status", async () => {
    const ws = join(dir, "ws2");
    const agentDir = join(dir, "agent2");
    mkdirSync(ws, { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    const memPaths = memoryPaths(agentDir);
    ensureFiles(memPaths);
    const { createModelRuntime } = await import("../../src/models/runtime.ts");
    const { memoryStatusTool } = await import("../../src/memory/tools.ts");
    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({
      provider: "faux",
      api: "faux-api",
      models: [{ id: "m", reasoning: false, contextWindow: 128_000, maxTokens: 4000 }],
    });
    let seenTools: string[] = [];
    core.setResponses([
      (ctx) => {
        seenTools = getCurrentTools(ctx.messages as Parameters<typeof getCurrentTools>[0]).map((t) => t.name).sort();
        return fauxAssistantMessage("done");
      },
    ]);
    runtime.registerProvider("faux", {
      api: "faux-api", apiKey: "x", baseUrl: "http://faux.invalid", streamSimple: core.streamSimple, models: core.models,
    });
    const snap = createSnapshots({ paths: memPaths, limits: { memoryBytes: 8192, userBytes: 4096 }, log: quiet });
    const agent = await openAgent({
      agentDir,
      envFile: join(dir, ".env"),
      workspace: ws,
      sessionDir: join(dir, "sess"),
      timezone: "UTC",
      runtime,
      model: { provider: "faux", model: "m" },
      compactModel: { provider: "faux", model: "m" },
      ephemeral: true,
      upkeep: true,
      customTools: [memoryStatusTool(snap, { paths: memPaths, limits: { memoryBytes: 8192, userBytes: 4096 } })],
      approval: { check: async () => ({ allow: true }) },
      hiddenEnv: [],
      memory: { snap, idleRefreshMinutes: 5 },
    });
    await agent.prompt("run upkeep");
    expect(agent.mcpStatus).toBeUndefined();
    expect(seenTools).toEqual(["edit", "memory_status", "read", "write"]);
    await agent.dispose();
  });
});

describe("nightly retention", () => {
  test("prunes runs at 90 days and approvals and Watch history at 30 days, using the clock it is given", () => {
    const now = Date.UTC(2026, 11, 4, 3, 0, 0);
    const cuts: Record<string, number> = {};
    const removed = pruneActivity({
      pruneRuns: (before) => { cuts.runs = before; return 3; },
      pruneApprovals: (before) => { cuts.approvals = before; return 4; },
      pruneWatchHistory: (before) => { cuts.watch = before; return 5; },
    }, now);
    expect(removed).toEqual({ runs: 3, approvals: 4, watch: 5 });
    expect(cuts.runs).toBe(now - RUN_RETENTION_MS);
    expect(cuts.approvals).toBe(now - ACTIVITY_RETENTION_MS);
    expect(cuts.watch).toBe(now - ACTIVITY_RETENTION_MS);
    expect(RUN_RETENTION_MS).toBe(90 * 86400_000);
    expect(ACTIVITY_RETENTION_MS).toBe(30 * 86400_000);
  });
});
