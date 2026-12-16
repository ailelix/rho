import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage, type Context, type Model } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { RoleDecider } from "../../src/approval/decider.ts";
import { RuleFile } from "../../src/approval/rules.ts";
import { Approvals } from "../../src/approval/service.ts";
import type { RhoConfig } from "../../src/config/load.ts";
import { Scheduler } from "../../src/cron/scheduler.ts";
import { CronStore, SILENT_PLACE } from "../../src/cron/store.ts";
import { openAgent } from "../../src/engine/agent.ts";
import { makeImageDescriber } from "../../src/engine/vision.ts";
import { CommandRegistry, approvalCommands, coreCommands } from "../../src/gateway/commands.ts";
import type { Outgoing, Place } from "../../src/gateway/platform.ts";
import { sessionCommands } from "../../src/gateway/session-commands.ts";
import { installWiring } from "../../src/install/wiring.ts";
import { memoryPaths } from "../../src/memory/files.ts";
import { ensureUpkeepEntry } from "../../src/cron/upkeep-entry.ts";
import { parseModelRef } from "../../src/models/ref.ts";
import { resolveRoles } from "../../src/models/roles.ts";
import { createModelRuntime } from "../../src/models/runtime.ts";
import { RoleReflector } from "../../src/reflect/reflect.ts";
import { buildRouter } from "../../src/app/gateway.ts";
import { GrantStore, MetaStore, openDb, PlanStore, SavedRuleStore, SessionStore } from "../../src/store/db.ts";
import { recordUsageEvent, usageBySource } from "../../src/store/usage.ts";
import { RoleTitler } from "../../src/gateway/title.ts";
import { recorder } from "../fakes.ts";

const ENV = ["HOME", "PI_CODING_AGENT_DIR", "RHO_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
const saved: Record<string, string | undefined> = {};
let sandbox: string;
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "rho-usage-gw-"));
  for (const k of ENV) { saved[k] = process.env[k]; process.env[k] = join(sandbox, k.toLowerCase()); }
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(sandbox, { recursive: true, force: true });
});

const place1: Place = { platform: "discord", key: "c1", title: "general" };
const place2: Place = { platform: "discord", key: "c2", title: "other" };

interface LedgerRow {
  provider: string;
  model: string;
  source: string;
  role: string | null;
  session_id: string | null;
  cron_entry_id: string | null;
  input: number;
  output: number;
  cost: number | null;
}

describe("v5 Plan 1 end-to-end usage recording with faux models and real rho.db", () => {
  test("records attached, detached, subagent (fg & bg), cron, upkeep, install, compact, approval, title, reflect, vision, and retries", async () => {
    const dir = mkdtempSync(join(sandbox, "gw-"));
    const dataDir = join(dir, "data");
    const workspace = join(dir, "workspace");
    const configDir = join(dir, "config");
    const agentDir = join(dataDir, "agent");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
      compaction: { keepRecentTokens: 500 },
      retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 },
    }));

    const db = openDb(join(dataDir, "rho.db"));
    const sink = (ev: Parameters<typeof recordUsageEvent>[1]) => recordUsageEvent(db, ev);

    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({
      provider: "faux",
      api: "faux-api",
      models: [
        { id: "main", reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 4000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        { id: "vision", reasoning: false, input: ["text", "image"], contextWindow: 128_000, maxTokens: 4000, cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } },
        { id: "small", reasoning: false, input: ["text"], contextWindow: 128_000, maxTokens: 4000, cost: { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 } },
      ],
    });

    let firstAttachCalls = 0;
    let spawnStep = 0;
    core.setResponses(Array.from({ length: 100 }, () => (ctx) => {
      const s = JSON.stringify(ctx);
      if (s.includes("context summarization assistant")) {
        return fauxAssistantMessage("Compacted summary");
      }
      if (s.includes("Install request from the user:")) {
        return fauxAssistantMessage('```json\n{"outcome":"unclear","summary":"nothing clear"}\n```');
      }
      if (s.includes("fg work") && s.includes("running as a subagent")) {
        return fauxAssistantMessage("fg subagent done");
      }
      if (s.includes("bg work") && s.includes("running as a subagent")) {
        return fauxAssistantMessage("bg subagent done");
      }
      if (s.includes("Say cron hello")) {
        return fauxAssistantMessage("cron ok");
      }
      if (s.includes("Maintain rho's memory")) {
        return fauxAssistantMessage("upkeep ok");
      }
      if (s.includes("work detached") && !s.includes("hello after load")) {
        return fauxAssistantMessage("bg reply");
      }
      if (s.includes("hello after load")) {
        return fauxAssistantMessage("now attached in c2");
      }
      if (s.includes("describe and run")) {
        if (s.includes("rm -rf nope\\n") || s.includes('"toolCall"') || s.includes("toolResult")) return fauxAssistantMessage("A".repeat(250));
        firstAttachCalls++;
        if (firstAttachCalls === 1) return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 transient" });
        if (firstAttachCalls === 2) return fauxAssistantMessage(fauxToolCall("bash", { command: "rm -rf nope" }));
        return fauxAssistantMessage("A".repeat(250));
      }
      if (s.includes("spawn subagents")) {
        spawnStep++;
        if (spawnStep === 1) return fauxAssistantMessage(fauxToolCall("subagent", { task: "fg work", role: "smol" }));
        if (spawnStep === 2) return fauxAssistantMessage(fauxToolCall("subagent", { task: "bg work", role: "smol", background: true }));
        return fauxAssistantMessage("parent done");
      }
      return fauxAssistantMessage("default reply");
    }));
    runtime.registerProvider("faux", {
      api: "faux-api",
      apiKey: "x",
      baseUrl: "http://faux.invalid",
      streamSimple: core.streamSimple,
      models: core.models,
    });
    const apiSourceId = `gw-usage-${Date.now()}`;
    registerApiProvider({ api: core.api, stream: core.stream, streamSimple: core.streamSimple }, apiSourceId);

    const roleComplete = (text: string) => async (m: Model<any>, _c: Context): Promise<AssistantMessage> => ({
      role: "assistant",
      content: [{ type: "text", text }],
      api: "faux-api",
      provider: m.provider,
      model: m.id,
      usage: { input: 25, output: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 40, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.001 } },
      stopReason: "stop",
      timestamp: Date.now(),
    });

    const cfg: RhoConfig = {
      paths: { configFile: join(configDir, "config.toml"), configDir, dataDir, workDir: workspace },
      timezone: "UTC",
      platforms: {},
      web: { enabled: false, listen: "127.0.0.1:7300", hostname: "127.0.0.1", port: 7300, trustedLan: [], trustedProxies: [], hosts: [] },
      search: { provider: "off" },
      speech: {},
      runs: { maxTurns: 10, maxMinutes: 1, progressEvery: 0, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      goal: { maxRounds: 20, maxHours: 4 },
      sessions: { idleDisposeMinutes: 30, compactAt: 0 },
      roles: {
        default: { model: "faux/main", fallback: [] },
        compact: { model: "faux/small", fallback: [] },
        approval: { model: "faux/small", fallback: [] },
        title: { model: "faux/small", fallback: [] },
        reflect: { model: "faux/small", fallback: [] },
        vision: { model: "faux/vision", fallback: [] },
        cron: { model: "faux/main", fallback: [] },
        memory: { model: "faux/main", fallback: [] },
        smol: { model: "faux/small", fallback: [] },
      },
      models: {},
      providers: {},
      approval: { mode: "auto", policy: "", timeoutSeconds: 5, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
      cron: { enabled: true, jobTimeoutSeconds: 30, tickSeconds: 30 },
      memory: {
        enabled: false,
        memoryBytes: 8192,
        userBytes: 4096,
        nudgeEveryTurns: 0,
        nudgeEveryMinutes: 0,
        idleRefreshMinutes: 5,
        noteBytes: 2048,
        injectMaxNotes: 5,
        injectMaxBytes: 4000,
        genericShare: 0.1,
      },
      reflect: { maxChars: 8000, withheldResults: [], timeoutSeconds: 10 },
      log: { level: "info", maxSizeMb: 10, keep: 5 },
      experimental: { approvalDecision: false },
      acp: { agents: {} },
      a2a: { agents: {} },
      dotenvNames: [],
    };

    const roles = resolveRoles(cfg.roles);
    const defaultRole = roles.get("default")!;
    const compactRole = roles.get("compact")!;
    const cronRole = roles.get("cron")!;

    const store = new SessionStore(db);
    const plans = new PlanStore(db);
    const cronStore = new CronStore(db);
    const metaStore = new MetaStore(db);
    const ruleFile = new RuleFile(join(configDir, "rules.toml"), undefined, new SavedRuleStore(db));
    ruleFile.load();

    const approvals = new Approvals({
      config: cfg.approval,
      ruleFile,
      grants: new GrantStore(db),
      decider: new RoleDecider(runtime, roles.get("approval")!, roleComplete("APPROVE"), 5000, {}, sink),
      workspace,
      home: dir,
      protectedFiles: [cfg.paths.configFile],
      rhoPid: process.pid,
      installPaths: { agentDir, dataDir },
      scratchDirs: [],
    });

    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);
    for (const c of sessionCommands()) commands.register(c);
    for (const c of approvalCommands()) commands.register(c);

    const outs = new Map<string, Outgoing>([
      ["discord:c1", recorder()],
      ["discord:c2", recorder()],
    ]);

    let router!: ReturnType<typeof buildRouter>;
    const install = installWiring({
      agentDir,
      dataDir,
      configDir,
      localRoots: [workspace],
      searchTools: [],
      approvals,
      router: () => router,
    });
    for (const c of install.commands()) commands.register(c);

    const sessionDir = join(dataDir, "sessions");
    mkdirSync(sessionDir, { recursive: true });
    const cronCtx = { store: cronStore, timeZone: "UTC", timeoutSeconds: 30, now: () => new Date(), scheduler: { nudge() {} } };

    router = buildRouter({
      cfg,
      runtime,
      envFile: join(configDir, ".env"),
      store,
      plans,
      commands,
      roles,
      defaultRole,
      reflector: new RoleReflector(runtime, roles.get("reflect")!.primary, roleComplete("OK"), 5000, undefined, sink),
      titler: new RoleTitler(runtime, roles.get("title")!.primary, roleComplete("Test Session"), 5000, sink),
      approvals,
      describeImages: makeImageDescriber(runtime, roles.get("vision")!, roleComplete("A test image"), {}, sink),
      openAgent,
      common: () => ({ agentDir, envFile: join(configDir, ".env"), workspace, timezone: "UTC", runtime, compactModel: compactRole.primary, hiddenEnv: [] }),
      sessionDirFor: () => sessionDir,
      toolsFor: () => [],
      cronOn: true,
      cronCtx,
      cronStore,
      memPaths: memoryPaths(agentDir),
      memLimits: { memoryBytes: 8192, userBytes: 4096 },
      snapshotFor: () => { throw new Error("unused"); },
      dataDir,
      workspace,
      home: dir,
      installToolsFor: (r) => install.toolsFor(r),
      outgoingFor: (id) => outs.get(id),
      recordUsage: sink,
    });

    try {
      // 1. Attached run with: retry, image (vision), bash (approval), long reply (reflect + title).
      await router.message(place1, outs.get("discord:c1")!, "describe and run", [{ type: "image", data: "ZmFrZQ==", mimeType: "image/png" }]);
      await router.whenIdle(place1);
      // Let title complete on the chain.
      await new Promise((r) => setTimeout(r, 20));
      const attachedSessionId = store.attached("discord:c1")!.id;

      // 2. Manual /compact on the attached session (needs enough content to compact).
      await router.message(place1, outs.get("discord:c1")!, "add more context " + "word ".repeat(600));
      await router.whenIdle(place1);
      await router.message(place1, outs.get("discord:c1")!, "/compact");

      // 3. Foreground + background subagent on attached session.
      await router.message(place1, outs.get("discord:c1")!, "spawn subagents");
      await router.whenIdle(place1);
      await new Promise((r) => setTimeout(r, 50));
      await router.whenIdle(place1);

      // 4. Detached (/bg) run.
      await router.message(place1, outs.get("discord:c1")!, "/bg work detached");
      await new Promise((r) => setTimeout(r, 50));
      const bgSession = store.ids().find((id) => id !== attachedSessionId)!;

      // 5. /session load attaches the detached session; next run records attached.
      await router.message(place2, outs.get("discord:c2")!, `/session load ${bgSession.slice(0, 6)}`);
      await router.message(place2, outs.get("discord:c2")!, "hello after load");
      await router.whenIdle(place2);

      // 6. Install via /install command.
      await router.message(place1, outs.get("discord:c1")!, "/install unclear-thing");

      // 7. Cron task + upkeep via Scheduler.
      const cronEntry = cronStore.add({
        kind: "task",
        body: "Say cron hello",
        schedule: { kind: "once", at: new Date(1000) },
        place: "discord:c1",
        preGrants: [],
        paused: false,
        timeoutSeconds: 30,
        now: new Date(500),
        timeZone: "UTC",
      });
      const upkeepEntry = ensureUpkeepEntry(cronStore, metaStore, { now: new Date(500), timeZone: "UTC", timeoutSeconds: 30 })!;
      cronStore.update(upkeepEntry.id, { nextAt: new Date(1000) });

      // Write a tiny session file so upkeep sees recent messages and does not skip.
      writeFileSync(
        join(sessionDir, "recent.jsonl"),
        `${JSON.stringify({ type: "message", timestamp: new Date(1500).toISOString(), message: { role: "user", content: [{ type: "text", text: "remember this fact" }] } })}\n`,
      );

      const scheduler = new Scheduler({
        store: cronStore,
        target: { post: async () => ["m1"] },
        runTask: async (entry) => {
          if (entry.upkeep) {
            return router.unattended(place1, `${entry.body}\n\nMaterial`, entry.preGrants, roles.get("memory") ?? cronRole, {
              upkeep: true,
              cronEntryId: entry.id,
              roleName: entry.role ?? "memory",
            });
          }
          return router.unattended(place1, entry.body, entry.preGrants, cronRole, {
            cronEntryId: entry.id,
            roleName: entry.role ?? "cron",
          });
        },
        dataDir,
        workspace,
        timeZone: "UTC",
        hiddenEnv: [],
        now: () => new Date(2000),
      });
      await scheduler.tick();
      await scheduler.stop();
      await router.shutdown();

      const rows = db.query("SELECT provider, model, source, role, session_id, cron_entry_id, input, output, cost FROM usage ORDER BY id").all() as LedgerRow[];

      const bySource = (src: string) => rows.filter((r) => r.source === src);

      // Attached & retries: step 1 had 1 failed attempt (503) + 2 successful assistant turns, plus context msg, subagent parent turns, and reattached bgSession.
      expect(bySource("attached").some((r) => r.session_id === attachedSessionId && r.role === "default")).toBe(true);
      expect(bySource("attached").some((r) => r.session_id === bgSession && r.role === "default")).toBe(true);
      // Retried attempt + retry success = at least 2 rows from step 1's first prompt.
      expect(bySource("attached").length).toBeGreaterThanOrEqual(4);

      // Detached (/bg) before it was loaded into place2.
      expect(bySource("detached")).toHaveLength(1);
      expect(bySource("detached")[0]).toMatchObject({ source: "detached", session_id: bgSession, role: "default" });

      // Subagent (fg & bg).
      expect(bySource("subagent").length).toBeGreaterThanOrEqual(2);
      expect(bySource("subagent").every((r) => r.session_id === attachedSessionId && r.role === "smol")).toBe(true);

      // Cron & upkeep.
      expect(bySource("cron")).toHaveLength(1);
      expect(bySource("cron")[0]).toMatchObject({ source: "cron", cron_entry_id: cronEntry.id, session_id: null, role: "cron" });
      expect(bySource("upkeep")).toHaveLength(1);
      expect(bySource("upkeep")[0]).toMatchObject({ source: "upkeep", cron_entry_id: upkeepEntry.id, session_id: null, role: "memory" });

      // Install.
      expect(bySource("install")).toHaveLength(1);
      expect(bySource("install")[0]).toMatchObject({ source: "install", session_id: null, role: "default" });

      // Compaction.
      expect(bySource("compaction")).toHaveLength(1);
      expect(bySource("compaction")[0]).toMatchObject({ source: "compaction", model: "small", role: "compact", session_id: attachedSessionId });

      // Role calls: approval, title, reflect, vision.
      expect(bySource("approval").some((r) => r.session_id === attachedSessionId && r.role === "approval")).toBe(true);
      expect(bySource("title").some((r) => r.session_id === attachedSessionId && r.role === "title")).toBe(true);
      expect(bySource("reflect").some((r) => r.session_id === attachedSessionId && r.role === "reflect")).toBe(true);
      expect(bySource("vision").some((r) => r.session_id === attachedSessionId && r.role === "vision")).toBe(true);

      // usageBySource breaks cron down by entry (raw name and body); upkeep stays one row.
      const summary = usageBySource(db, {});
      expect(summary.find((s) => s.source === "cron")?.entries?.[0]?.body).toBe("Say cron hello");
      const upkeepSummary = summary.find((s) => s.source === "upkeep");
      expect(upkeepSummary?.calls).toBeGreaterThan(0);
      expect(upkeepSummary?.entries).toBeUndefined();
    } finally {
      unregisterApiProviders(apiSourceId);
      db.close();
    }
  });
});
