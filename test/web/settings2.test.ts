import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import * as applyMod from "../../src/install/apply.ts";
import { RuleFile } from "../../src/approval/rules.ts";
import type { WebConfig } from "../../src/config/load.ts";
import { Scheduler } from "../../src/cron/scheduler.ts";
import { CronStore } from "../../src/cron/store.ts";
import { webhookTokenMatches } from "../../src/cron/webhook-token.ts";
import { WatchStore } from "../../src/cron/watch/store.ts";
import type { GateResult } from "../../src/cron/watch/gate.ts";
import { itemHash } from "../../src/cron/watch/items.ts";
import { ensureFiles, memoryPaths } from "../../src/memory/files.ts";
import { createNoteIndex, notesDir } from "../../src/memory/notes.ts";
import { soulPath } from "../../src/engine/soul.ts";
import { UPKEEP_SEEDED_KEY } from "../../src/memory/upkeep.ts";
import { MetaStore, openDb, WebSessionStore } from "../../src/store/db.ts";
import { WebServer } from "../../src/web/server.ts";
import { createSettingsHandler } from "../../src/web/settings.ts";

function minimalRuntime(): ModelRuntime {
  return {
    listModels: () => [],
    getModels: () => [],
    getProviders: () => [],
    getProvider: () => undefined,
    getProviderAuthStatus: () => ({ configured: false }),
    getModelLevels: () => [],
    login: async () => ({}) as never,
  } as unknown as ModelRuntime;
}

describe("web settings II APIs", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function setupHarness(
    over: { onOwnerEdit?: () => number; memoryEnabled?: boolean } = {},
    behavior: { lateScheduler?: boolean } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "rho-web-settings2-"));
    const agentDir = join(root, "agent");
    const dataDir = join(root, "data");
    const workspace = join(root, "workspace");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspace, { recursive: true });

    const configFile = join(root, "config.toml");
    const envFile = join(root, ".env");
    const rulesFile = join(root, "rules.toml");

    writeFileSync(
      configFile,
      [
        "[general]",
        'timezone = "UTC"',
        "[roles]",
        'default = "openai/gpt-4o"',
        "[approval]",
        'mode = "ask"',
        'policy = ""',
      ].join("\n") + "\n",
    );
    writeFileSync(envFile, "EXISTING_SECRET=supersecret999\n");

    const memPaths = memoryPaths(agentDir);
    const memLimits = { memoryBytes: 100, userBytes: 80 };
    ensureFiles(memPaths);
    const nDir = notesDir(agentDir);
    mkdirSync(nDir, { recursive: true });
    const noteIndex = createNoteIndex(nDir);

    const ruleFile = new RuleFile(rulesFile);
    ruleFile.append(["bash(ls *)", "read(*)"]);
    ruleFile.load();

    const db = openDb(join(dataDir, "rho.db"));
    const sessions = new WebSessionStore(db);
    const cronStore = new CronStore(db);
    const watchStore = new WatchStore(db);
    const metaStore = new MetaStore(db);
    let gateResult: GateResult = { ok: true, output: '["a","b"]' };
    const ranEntries: string[] = [];
    let upkeepRuns = 0;
    let refreshes = 0;

    const scheduler = new Scheduler({
      store: cronStore,
      target: { post: async () => [] },
      runTask: async (entry) => {
        ranEntries.push(entry.id);
        return `Ran ${entry.body}`;
      },
      dataDir,
      workspace,
      timeZone: "UTC",
      hiddenEnv: [],
    });

    let activeScheduler: Scheduler | undefined = behavior.lateScheduler ? undefined : scheduler;

    // Put a local source directory for skill installation test
    const localSkillSrc = join(workspace, "my-skill");
    mkdirSync(localSkillSrc, { recursive: true });
    writeFileSync(join(localSkillSrc, "SKILL.md"), "---\nname: demo-skill\ndescription: Demo\n---\nHello.\n");

    const handler = createSettingsHandler({
      configFile,
      envFile,
      agentDir,
      runtime: minimalRuntime(),
      env: { HOME: root, EXISTING_SECRET: "supersecret999" },
      settings2: {
        dataDir,
        workspace,
        cronStore,
        metaStore,
        watch: {
          store: watchStore,
          validateGate: (gate) => (gate.type === "mcp" && gate.server === "missing" ? 'MCP server "missing" is not configured in mcp.json' : undefined),
          runGate: async () => gateResult,
        },
        scheduler: () => activeScheduler,
        timeZone: "UTC",
        cronTimeoutSeconds: 60,
        memPaths,
        memLimits,
        notes: { index: noteIndex, dir: nDir, noteBytes: 2048 },
        places: async () => [{ id: "discord:dm-1", title: "DM", home: true }, { id: "web:web", title: "WebUI", home: false }],
        ruleFile,
        rulesPath: rulesFile,
        runInstall: async (_req, o) => {
          const ok = await o.ask("Install demo-skill?");
          if (!ok) return { text: "Cancelled", installed: false };
          const token = await o.secret("DEMO_API_TOKEN");
          writeFileSync(envFile, readFileSync(envFile, "utf8") + `DEMO_API_TOKEN=${token ?? ""}\n`);
          mkdirSync(join(agentDir, "skills", "demo-skill"), { recursive: true });
          writeFileSync(join(agentDir, "skills", "demo-skill", "SKILL.md"), "# Demo");
          return { text: "Installed skill demo-skill.", installed: true };
        },
        runUpkeepNow: async () => {
          upkeepRuns++;
          return "Upkeep completed";
        },
        refreshLive: async () => {
          refreshes++;
          return "Reloaded skills and MCP servers.";
        },
        ...over,
      },
    });

    activeScheduler = scheduler;

    const webCfg: WebConfig = {
      enabled: true,
      listen: "127.0.0.1:0",
      hostname: "127.0.0.1",
      port: 0,
      trustedProxies: [],
      trustedLan: [],
      hosts: [],
    };
    const server = new WebServer({ web: webCfg, sessions, onApi: (ctx) => handler(ctx) });
    server.start();

    cleanups.push(async () => {
      await scheduler.stop();
      await server.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    return {
      root,
      agentDir,
      configFile,
      envFile,
      memPaths,
      notesDir: nDir,
      cronStore,
      metaStore,
      watchStore,
      setGate: (r: GateResult) => { gateResult = r; },
      scheduler,
      ruleFile,
      rulesFile,
      server,
      ranEntries,
      getUpkeepRuns: () => upkeepRuns,
      getRefreshes: () => refreshes,
    };
  }

  test("MCP CRUD, Skills delete, interactive install pipeline, and live refresh", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    // Add manual MCP stdio server with write-only secret
    const addMcp = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "github",
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        exposure: "deferred",
        env: { GITHUB_PERSONAL_ACCESS_TOKEN: "${GITHUB_PERSONAL_ACCESS_TOKEN}" },
        secrets: { GITHUB_PERSONAL_ACCESS_TOKEN: "ghp_secret_123" },
      }),
    });
    expect(addMcp.status).toBe(200);
    expect(readFileSync(h.envFile, "utf8")).toContain("GITHUB_PERSONAL_ACCESS_TOKEN=ghp_secret_123");

    const listMcp = await fetch(`${h.server.url}/api/mcp`);
    expect(listMcp.status).toBe(200);
    const mcpText = await listMcp.text();
    expect(mcpText).not.toContain("ghp_secret_123");
    const mcpData = JSON.parse(mcpText) as { servers: { name: string; command?: string }[] };
    expect(mcpData.servers.map((s) => s.name)).toEqual(["github"]);

    // Run interactive install pipeline (confirm + secret)
    const startRes = await fetch(`${h.server.url}/api/install/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ request: "./my-skill" }),
    });
    expect(startRes.status).toBe(200);
    const { id } = (await startRes.json()) as { id: string };

    let st: { status: string; pendingPrompt?: { promptId: string; kind: string }; installed?: boolean } = { status: "running" };
    for (let i = 0; i < 30; i++) {
      st = (await (await fetch(`${h.server.url}/api/install/${id}`)).json()) as typeof st;
      if (st.pendingPrompt?.kind === "confirm") break;
      await Bun.sleep(10);
    }
    expect(st.pendingPrompt?.kind).toBe("confirm");

    await fetch(`${h.server.url}/api/install/${id}/answer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ promptId: st.pendingPrompt!.promptId, confirm: true }),
    });

    for (let i = 0; i < 30; i++) {
      st = (await (await fetch(`${h.server.url}/api/install/${id}`)).json()) as typeof st;
      if (st.pendingPrompt?.kind === "secret") break;
      await Bun.sleep(10);
    }
    expect(st.pendingPrompt?.kind).toBe("secret");

    await fetch(`${h.server.url}/api/install/${id}/answer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ promptId: st.pendingPrompt!.promptId, value: "tok-999" }),
    });

    for (let i = 0; i < 30; i++) {
      st = (await (await fetch(`${h.server.url}/api/install/${id}`)).json()) as typeof st;
      if (st.status === "done" || st.status === "error") break;
      await Bun.sleep(10);
    }
    expect(st.status).toBe("done");
    expect(st.installed).toBe(true);

    // Skills list & delete
    const skRes = await fetch(`${h.server.url}/api/skills`);
    const skData = (await skRes.json()) as { skills: { name: string }[] };
    expect(skData.skills.map((s) => s.name)).toContain("demo-skill");

    const delSk = await fetch(`${h.server.url}/api/skills/demo-skill`, { method: "DELETE", headers });
    expect(delSk.status).toBe(200);
    expect(existsSync(join(h.agentDir, "skills", "demo-skill"))).toBe(false);

    // Delete MCP + refresh live
    expect((await fetch(`${h.server.url}/api/mcp/github`, { method: "DELETE", headers })).status).toBe(200);
    expect((await fetch(`${h.server.url}/api/refresh`, { method: "POST", headers })).status).toBe(200);
    expect(h.getRefreshes()).toBe(1);
  });

  test("places lists where cron output can go", async () => {
    const h = setupHarness();
    const res = await fetch(`${h.server.url}/api/places`, { headers: { Origin: h.server.url } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      places: [{ id: "discord:dm-1", title: "DM", home: true }, { id: "web:web", title: "WebUI", home: false }],
    });
  });

  test("Cron CRUD, pause, run-once without shifting nextAt, and trigger history", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const createRes = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Digest",
        kind: "task",
        scheduleKind: "cron",
        scheduleValue: "0 9 * * *",
        place: "web:web",
        body: "Morning digest",
        preGrants: ["read(*)"],
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { entry: { id: string; name: string | null; label: string; nextAt: number | null; paused: boolean } };
    expect(created.entry).toMatchObject({ name: "Digest", label: "Digest" });
    const id = created.entry.id;
    const origNextAt = created.entry.nextAt;

    // Pause entry
    const pauseRes = await fetch(`${h.server.url}/api/cron/${id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ paused: true }),
    });
    expect(pauseRes.status).toBe(200);
    expect(((await pauseRes.json()) as { entry: { paused: boolean } }).entry.paused).toBe(true);

    // Run once now even while paused, without advancing nextAt
    const runRes = await fetch(`${h.server.url}/api/cron/${id}/run`, { method: "POST", headers });
    expect(runRes.status).toBe(200);

    await Bun.sleep(30);
    expect(h.ranEntries).toEqual([id]);
    expect(h.cronStore.get(id)?.nextAt?.getTime() ?? null).toBe(origNextAt);

    const histRes = await fetch(`${h.server.url}/api/cron/${id}/history`);
    expect(histRes.status).toBe(200);
    const hist = (await histRes.json()) as { triggers: { status: string; output: string }[] };
    expect(hist.triggers[0]).toMatchObject({ status: "done", output: "Ran Morning digest" });

    expect((await fetch(`${h.server.url}/api/cron/${id}`, { method: "DELETE", headers })).status).toBe(200);
    expect(h.cronStore.get(id)).toBeUndefined();
  });

  test("cron API resolves a scheduler installed after the settings handler", async () => {
    const h = setupHarness({}, { lateScheduler: true });
    const nudge = spyOn(h.scheduler, "nudge");
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const createRes = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "task",
        name: "Late scheduler",
        scheduleKind: "cron",
        scheduleValue: "0 9 * * *",
        place: "web:web",
        body: "Late scheduler",
      }),
    });
    expect(createRes.status).toBe(200);
    const created = (await createRes.json()) as { entry: { id: string } };

    const runRes = await fetch(`${h.server.url}/api/cron/${created.entry.id}/run`, { method: "POST", headers });
    expect(await runRes.json()).toMatchObject({ ok: true });
    expect(runRes.status).toBe(200);
    expect(nudge).toHaveBeenCalledTimes(1);
  });

  test("Watch CRUD validates its place, gate and criteria, seeds current items, and shows state", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const make = (over: Record<string, unknown> = {}) => fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Bank mail", kind: "watch", scheduleKind: "cron", scheduleValue: "0 * * * *",
        place: "discord:dm-1", criteria: "anything from the bank",
        gate: { type: "mcp", server: "mail", tool: "search", args: { query: "bank" } },
        ...over,
      }),
    });

    expect((await make({ place: "" })).status).toBe(400);
    expect((await make({ criteria: " " })).status).toBe(400);
    expect((await make({ gate: { type: "mcp", server: "missing", tool: "x", args: {} } })).status).toBe(400);

    h.setGate({ ok: false, error: "connection refused" });
    const failed = await make();
    expect(failed.status).toBe(400);
    expect(h.cronStore.list()).toEqual([]);

    h.setGate({ ok: true, output: '["a","b"]' });
    const res = await make();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entry: { id: string; kind: string; criteria: string; gate: unknown; watch: { gateOk: boolean; lastCheckAt: number } }; seeded: number };
    expect(body.seeded).toBe(2);
    expect(body.entry).toMatchObject({ kind: "watch", criteria: "anything from the bank", gate: { type: "mcp", server: "mail", tool: "search", args: { query: "bank" } } });
    expect(body.entry.watch.gateOk).toBe(true);
    expect(body.entry.watch.lastCheckAt).toBeGreaterThan(0);
    expect(h.watchStore.seen(body.entry.id, ['"a"', '"b"'].map(itemHash)).size).toBe(2);

    const list = (await (await fetch(`${h.server.url}/api/cron`)).json()) as { entries: { id: string; watch?: { gateOk: boolean } }[] };
    expect(list.entries.find((e) => e.id === body.entry.id)?.watch?.gateOk).toBe(true);

    // Criteria edits are plain; a gate edit re-runs and re-seeds; a failing gate leaves the old one.
    expect((await fetch(`${h.server.url}/api/cron/${body.entry.id}`, { method: "PUT", headers, body: JSON.stringify({ criteria: "only transfers" }) })).status).toBe(200);
    h.setGate({ ok: true, output: '["c"]' });
    const regated = await fetch(`${h.server.url}/api/cron/${body.entry.id}`, { method: "PUT", headers, body: JSON.stringify({ gate: { type: "script", script: "check.sh" } }) });
    expect(regated.status).toBe(200);
    expect((await regated.json() as { entry: { gate: unknown } }).entry.gate).toEqual({ type: "script", script: "check.sh" });
    h.setGate({ ok: false, error: "no" });
    expect((await fetch(`${h.server.url}/api/cron/${body.entry.id}`, { method: "PUT", headers, body: JSON.stringify({ gate: { type: "script", script: "other.sh" } }) })).status).toBe(400);
    expect(h.cronStore.get(body.entry.id)!.gate).toEqual({ type: "script", script: "check.sh" });
  });

  test("an owner save of a memory file applies to open sessions", async () => {
    let calls = 0;
    const h = setupHarness({ onOwnerEdit: () => { calls++; return 3; } });
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    for (const [index, name] of ["soul", "memory", "user"].entries()) {
      const res = await fetch(`${h.server.url}/api/memory/${name}`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ content: `Updated ${name}` }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { applied: number };
      expect(body.applied).toBe(3);
      expect(calls).toBe(index + 1);
    }
  });

  test("MCP add, edit and delete apply to open sessions", async () => {
    let calls = 0;
    const h = setupHarness({ onOwnerEdit: () => { calls++; return 3; } });
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const added = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "demo", transport: "stdio", command: "echo", args: ["ok"] }),
    });
    expect(added.status).toBe(200);
    const addedBody = (await added.json()) as { applied: number };
    expect(addedBody.applied).toBe(3);

    const removed = await fetch(`${h.server.url}/api/mcp/demo`, { method: "DELETE", headers });
    expect(removed.status).toBe(200);
    const removedBody = (await removed.json()) as { servers: unknown[]; errors: unknown[]; applied: number };
    expect(removedBody.servers).toEqual([]);
    expect(removedBody.errors).toEqual([]);
    expect(removedBody.applied).toBe(3);
    expect(calls).toBe(2);
  });

  test("note saves do not reload sessions", async () => {
    let calls = 0;
    const h = setupHarness({ onOwnerEdit: () => { calls++; return 3; } });
    const res = await fetch(`${h.server.url}/api/memory/notes/example`, {
      method: "PUT",
      headers: { Origin: h.server.url, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "---\nkeywords: [example]\n---\n# Example\nA fact.\n" }),
    });
    expect(res.status).toBe(200);
    expect(calls).toBe(0);
  });

  test("a failed save does not reload", async () => {
    let calls = 0;
    const h = setupHarness({ onOwnerEdit: () => { calls++; return 3; } });
    const res = await fetch(`${h.server.url}/api/memory/memory`, {
      method: "PUT",
      headers: { Origin: h.server.url, "Content-Type": "application/json" },
      body: JSON.stringify({ content: "x".repeat(101) }),
    });
    expect(res.status).toBe(400);
    expect(calls).toBe(0);
  });

  test("the memory view gives each file's mtime and whether memory is on", async () => {
    const h = setupHarness();
    writeFileSync(h.memPaths.memory, "fresh memory");
    const body = (await (await fetch(`${h.server.url}/api/memory`)).json()) as {
      memoryEnabled: boolean;
      files: { memory: { mtimeMs: number | null }; soul: { mtimeMs: number | null } };
    };
    expect(body.memoryEnabled).toBe(true);
    expect(typeof body.files.memory.mtimeMs).toBe("number");
    expect(body.files.soul.mtimeMs).toBeNull();

    const disabled = setupHarness({ memoryEnabled: false });
    const disabledBody = (await (await fetch(`${disabled.server.url}/api/memory`)).json()) as { memoryEnabled: boolean };
    expect(disabledBody.memoryEnabled).toBe(false);
  });

  test("Memory/Soul byte caps, direct upkeep run, upkeep re-enable, and approval rules CRUD", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    // Over-cap USER.md (limit 80) rejected
    const overUser = await fetch(`${h.server.url}/api/memory/user`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "x".repeat(90) }),
    });
    expect(overUser.status).toBe(400);

    // Valid MEMORY.md and SOUL.md succeed; >4096 SOUL.md fails
    expect(
      (await fetch(`${h.server.url}/api/memory/memory`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ content: "# Notes\nRemember tea." }),
      })).status,
    ).toBe(200);
    expect(readFileSync(h.memPaths.memory, "utf8")).toBe("# Notes\nRemember tea.");

    expect(
      (await fetch(`${h.server.url}/api/memory/soul`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ content: "y".repeat(5000) }),
      })).status,
    ).toBe(400);
    expect(
      (await fetch(`${h.server.url}/api/memory/soul`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ content: "Concise and helpful." }),
      })).status,
    ).toBe(200);

    // Upkeep runs directly even without cron entry
    const runUpkeep = await fetch(`${h.server.url}/api/memory/upkeep/run`, { method: "POST", headers });
    expect(runUpkeep.status).toBe(200);
    expect(h.getUpkeepRuns()).toBe(1);

    // Upkeep re-enable ignores upkeep_seeded=1 and creates entry
    h.metaStore.set(UPKEEP_SEEDED_KEY, "1");
    const enableUpkeep = await fetch(`${h.server.url}/api/memory/upkeep/enable`, { method: "POST", headers });
    expect(enableUpkeep.status).toBe(200);
    expect(h.cronStore.list().some((e) => e.upkeep)).toBe(true);

    // Approval mode & policy + live saved rule deletion
    const apRes = await fetch(`${h.server.url}/api/approval`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ mode: "auto", policy: "Deny rm -rf always." }),
    });
    expect(apRes.status).toBe(200);
    expect(readFileSync(h.configFile, "utf8")).toContain('mode = "auto"');

    const delRule = await fetch(`${h.server.url}/api/approval/rules/${encodeURIComponent("bash(ls *)")}`, { method: "DELETE", headers });
    expect(delRule.status).toBe(200);
    const ruleData = (await delRule.json()) as { savedRules: { allow: string[] } };
    expect(ruleData.savedRules.allow).toEqual(["read(*)"]);
    expect(h.ruleFile.rules().allow).toHaveLength(1);
  });

  test("SOUL/MEMORY/USER over cap return actual content; unreadable files block saving", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const bigSoul = "s".repeat(5000);
    const soulFile = soulPath(h.agentDir);
    writeFileSync(soulFile, bigSoul);
    const getOver = (await (await fetch(`${h.server.url}/api/memory`)).json()) as {
      files: { soul: { content: string; bytes: number; maxBytes: number; overLimit: boolean; error?: string } };
    };
    expect(getOver.files.soul.content).toBe(bigSoul);
    expect(getOver.files.soul.bytes).toBe(5000);
    expect(getOver.files.soul.overLimit).toBe(true);
    expect(getOver.files.soul.error).toBeUndefined();

    // Directory in place of SOUL.md is unreadable: error flagged and PUT refuses to overwrite
    rmSync(soulFile);
    mkdirSync(soulFile);
    const getBad = (await (await fetch(`${h.server.url}/api/memory`)).json()) as {
      files: { soul: { content: string; error?: string } };
    };
    expect(getBad.files.soul.content).toBe("");
    expect(getBad.files.soul.error).toBeDefined();
    const putBad = await fetch(`${h.server.url}/api/memory/soul`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "overwrite attempt" }),
    });
    expect(putBad.status).toBe(400);
  });

  test("cron API refuses silent or invalid place for tasks, while allowing silent jobs", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const silentTask = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "task", name: "T1", body: "bad task", scheduleKind: "cron", scheduleValue: "0 9 * * *", place: "" }),
    });
    expect(silentTask.status).toBe(400);

    const badPlaceTask = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "task", name: "T2", body: "bad task", scheduleKind: "cron", scheduleValue: "0 9 * * *", place: "invalid" }),
    });
    expect(badPlaceTask.status).toBe(400);

    const silentJob = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "job", name: "J1", body: "echo ok", scheduleKind: "cron", scheduleValue: "0 9 * * *", place: "" }),
    });
    expect(silentJob.status).toBe(200);

    const silentWatch = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "watch", name: "W1", criteria: "x", scheduleKind: "cron", scheduleValue: "0 9 * * *", place: "",
        gate: { type: "script", script: "x.sh" },
      }),
    });
    expect(silentWatch.status).toBe(400);

    const okTask = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "task", name: "T3", body: "check inbox", scheduleKind: "cron", scheduleValue: "0 9 * * *", place: "web:chat" }),
    });
    expect(okTask.status).toBe(200);
    const created = (await okTask.json()) as { entry: { id: string } };

    const editToSilent = await fetch(`${h.server.url}/api/cron/${created.entry.id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ place: "" }),
    });
    expect(editToSilent.status).toBe(400);
  });

  test("malformed percent-encoding returns 400 and approval DELETE supports rule body and mcp.json gets 0600", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    expect((await fetch(`${h.server.url}/api/approval/rules/%ZZ`, { method: "DELETE", headers })).status).toBe(400);
    expect((await fetch(`${h.server.url}/api/skills/%ZZ`, { method: "DELETE", headers })).status).toBe(400);
    expect((await fetch(`${h.server.url}/api/cron/%ZZ`, { method: "DELETE", headers })).status).toBe(400);

    h.ruleFile.append(["Read(docs/**)"]);
    const delByBody = await fetch(`${h.server.url}/api/approval/rules`, {
      method: "DELETE",
      headers,
      body: JSON.stringify({ rule: "Read(docs/**)" }),
    });
    expect(delByBody.status).toBe(200);
    expect(h.ruleFile.rules().allow.map((r) => r.source)).not.toContain("Read(docs/**)");

    const mcpRes = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "demo", transport: "stdio", command: "echo", args: ["ok"], exposure: "deferred" }),
    });
    expect(mcpRes.status).toBe(200);
    const mcpPath = join(h.agentDir, "mcp.json");
    expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
  });

  test("memory notes list, filter, get, PUT validation, DELETE, bad slug, and existing /api/memory/user", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    writeFileSync(
      join(h.notesDir, "nas.md"),
      "---\nkeywords: [NAS, 2080Ti]\n---\n# NAS\n(2026-11-02) 22G VRAM [[homelab]] [[missing-ref]]\n",
    );
    writeFileSync(
      join(h.notesDir, "homelab.md"),
      "---\nkeywords: [homelab, server]\n---\n# Homelab\nSee [[nas]]\n",
    );

    const listAll = (await (await fetch(`${h.server.url}/api/memory/notes`)).json()) as {
      notes: { slug: string; title: string; keywords: string[]; bytes: number; mtimeMs: number }[];
    };
    expect(listAll.notes.map((n) => n.slug).sort()).toEqual(["homelab", "nas"]);

    const listFiltered = (await (await fetch(`${h.server.url}/api/memory/notes?q=2080Ti`)).json()) as {
      notes: { slug: string }[];
    };
    expect(listFiltered.notes.map((n) => n.slug)).toEqual(["nas"]);

    const getNas = await fetch(`${h.server.url}/api/memory/notes/nas`);
    expect(getNas.status).toBe(200);
    const nasData = (await getNas.json()) as {
      slug: string;
      content: string;
      links: { slug: string; missing: boolean }[];
      backlinks: string[];
    };
    expect(nasData.slug).toBe("nas");
    expect(nasData.content).toContain("22G VRAM");
    expect(nasData.links).toEqual([
      { slug: "homelab", missing: false },
      { slug: "missing-ref", missing: true },
    ]);
    expect(nasData.backlinks).toEqual(["homelab"]);

    const invalidPut = await fetch(`${h.server.url}/api/memory/notes/bad`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "# No keywords\nfact" }),
    });
    expect(invalidPut.status).toBe(400);
    expect(((await invalidPut.json()) as { error: string }).error).toBe("a note needs keywords in its frontmatter");

    const validPut = await fetch(`${h.server.url}/api/memory/notes/gpu`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "---\nkeywords: [gpu]\n---\n# GPU\nSee [[nas]]\n" }),
    });
    expect(validPut.status).toBe(200);
    expect(existsSync(join(h.notesDir, "gpu.md"))).toBe(true);
    const gpuView = (await validPut.json()) as { slug: string; links: { slug: string; missing: boolean }[] };
    expect(gpuView.slug).toBe("gpu");
    expect(gpuView.links).toEqual([{ slug: "nas", missing: false }]);

    const badSlug = await fetch(`${h.server.url}/api/memory/notes/..%2Fx`);
    expect(badSlug.status).toBe(400);

    const delGpu = await fetch(`${h.server.url}/api/memory/notes/gpu`, { method: "DELETE", headers });
    expect(delGpu.status).toBe(204);
    expect(existsSync(join(h.notesDir, "gpu.md"))).toBe(false);
    expect((await fetch(`${h.server.url}/api/memory/notes/gpu`, { method: "DELETE", headers })).status).toBe(404);

    // Existing file editor branch remains intact
    const putUser = await fetch(`${h.server.url}/api/memory/user`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ content: "Prefers concise answers." }),
    });
    expect(putUser.status).toBe(200);
    expect(readFileSync(h.memPaths.user, "utf8")).toBe("Prefers concise answers.");
  });

  test("webhook cron create returns a token once, reset returns a new token, and GET /api/cron hides tokens", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const createTask = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Hook Task",
        kind: "task",
        scheduleKind: "webhook",
        scheduleValue: "",
        place: "web:web",
        body: "handle webhook",
      }),
    });
    expect(createTask.status).toBe(200);
    const created = (await createTask.json()) as {
      entry: { id: string; schedule: { kind: string }; nextAt: number | null; webhookTokenHash?: string; token?: string };
      token?: string;
    };
    expect(created.token).toBeString();
    expect(created.entry.schedule).toEqual({ kind: "webhook" });
    expect(created.entry.nextAt).toBeNull();
    expect(created.entry.webhookTokenHash).toBeUndefined();
    const stored1 = h.cronStore.get(created.entry.id)!;
    expect(webhookTokenMatches(created.token!, stored1.webhookTokenHash!)).toBe(true);

    // GET /api/cron must never expose any token or hash
    const listText = await (await fetch(`${h.server.url}/api/cron`)).text();
    expect(listText).not.toContain(created.token!);
    expect(listText).not.toContain("webhookTokenHash");
    expect(listText).not.toContain('"token"');

    // Reset token endpoint
    const resetRes = await fetch(`${h.server.url}/api/cron/${created.entry.id}/token`, {
      method: "POST",
      headers,
    });
    expect(resetRes.status).toBe(200);
    const resetBody = (await resetRes.json()) as { ok: boolean; token: string };
    expect(resetBody.ok).toBe(true);
    expect(resetBody.token).not.toBe(created.token);
    const stored2 = h.cronStore.get(created.entry.id)!;
    expect(webhookTokenMatches(created.token!, stored2.webhookTokenHash!)).toBe(false);
    expect(webhookTokenMatches(resetBody.token, stored2.webhookTokenHash!)).toBe(true);

    // Webhook watch: refuses gate, defaults dedup true, accepts dedup false
    const badWatch = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Bad", kind: "watch", scheduleKind: "webhook", place: "discord:dm-1",
        criteria: "x", gate: { type: "script", script: "x.sh" },
      }),
    });
    expect(badWatch.status).toBe(400);

    const hookWatch = await fetch(`${h.server.url}/api/cron`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Hook Watch", kind: "watch", scheduleKind: "webhook", place: "discord:dm-1",
        criteria: "urgent", dedup: false,
      }),
    });
    expect(hookWatch.status).toBe(200);
    const hwBody = (await hookWatch.json()) as { entry: { id: string; dedup?: boolean }; token?: string };
    expect(hwBody.token).toBeString();
    expect(hwBody.entry.dedup).toBe(false);
  });

  test("POST /api/mcp replace keeps non-form fields, clears omitted form fields, drops transport-specific keys on switch, and rolls back on error", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };
    const mcpPath = join(h.agentDir, "mcp.json");

    const initialSentry = {
      type: "http",
      url: "https://mcp.sentry.dev/mcp",
      headers: { Authorization: "Bearer ${EXISTING_SECRET}", "X-Old": "1" },
      oauth: { clientId: "cid-1", scope: "read" },
      auth: { provider: "sentry" },
      exposure: "deferred",
      toolExposure: { search: "direct" },
      enabled: false,
      timeout: 30,
      description: "Sentry MCP",
    };
    const initialLocal = {
      type: "stdio",
      command: "npx",
      args: ["-y", "local-mcp"],
      env: { FOO: "bar" },
      cwd: "/tmp/work",
      exposure: "codemode",
      toolExposure: { run: "hidden" },
      enabled: true,
      timeout: 15,
      description: "Local MCP",
    };
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { sentry: initialSentry, local: initialLocal } }, null, 2));

    // 1. Replace http server while omitting headers: keeps oauth/auth/toolExposure/etc., clears headers
    const editHttp = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "sentry",
        transport: "http",
        url: "https://mcp.sentry.dev/v2",
        exposure: "codemode",
        replace: true,
      }),
    });
    expect(editHttp.status).toBe(200);
    const docAfterHttp = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(docAfterHttp.mcpServers.sentry).toEqual({
      type: "http",
      url: "https://mcp.sentry.dev/v2",
      oauth: { clientId: "cid-1", scope: "read" },
      auth: { provider: "sentry" },
      exposure: "codemode",
      toolExposure: { search: "direct" },
      enabled: false,
      timeout: 30,
      description: "Sentry MCP",
    });
    expect("headers" in docAfterHttp.mcpServers.sentry!).toBe(false);

    // 2. Switch stdio -> http: drops command/args/env/cwd/type, keeps toolExposure/enabled/timeout/description
    const switchToHttp = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "local",
        transport: "http",
        url: "https://local.example/mcp",
        headers: { "X-Api": "v1" },
        exposure: "direct",
        replace: true,
      }),
    });
    expect(switchToHttp.status).toBe(200);
    const docAfterStdioToHttp = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(docAfterStdioToHttp.mcpServers.local).toEqual({
      url: "https://local.example/mcp",
      headers: { "X-Api": "v1" },
      exposure: "direct",
      toolExposure: { run: "hidden" },
      enabled: true,
      timeout: 15,
      description: "Local MCP",
    });

    // 3. Switch http -> stdio: drops url/headers/oauth/auth/type, keeps toolExposure/enabled/timeout/description
    const switchToStdio = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "sentry",
        transport: "stdio",
        command: "sentry-mcp",
        args: ["--stdio"],
        env: { SENTRY_ENV: "prod" },
        exposure: "hidden",
        replace: true,
      }),
    });
    expect(switchToStdio.status).toBe(200);
    const docAfterHttpToStdio = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(docAfterHttpToStdio.mcpServers.sentry).toEqual({
      command: "sentry-mcp",
      args: ["--stdio"],
      env: { SENTRY_ENV: "prod" },
      exposure: "hidden",
      toolExposure: { search: "direct" },
      enabled: false,
      timeout: 30,
      description: "Sentry MCP",
    });

    // 4. Clearing args and env on stdio replace removes them without resurrecting old values
    const clearStdio = await fetch(`${h.server.url}/api/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "sentry",
        transport: "stdio",
        command: "sentry-mcp",
        exposure: "hidden",
        replace: true,
      }),
    });
    expect(clearStdio.status).toBe(200);
    const docAfterClearStdio = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(docAfterClearStdio.mcpServers.sentry).toEqual({
      command: "sentry-mcp",
      exposure: "hidden",
      toolExposure: { search: "direct" },
      enabled: false,
      timeout: 30,
      description: "Sentry MCP",
    });

    // 5. Rollback on applyMcp error restores the original entry intact
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { sentry: initialSentry } }, null, 2));
    const origApplyMcp = applyMod.applyMcp;
    let firstCall = true;
    const spy = spyOn(applyMod, "applyMcp").mockImplementation((opts) => {
      if (firstCall) {
        firstCall = false;
        return { error: "simulated apply error" };
      }
      return origApplyMcp(opts);
    });
    try {
      const failedReplace = await fetch(`${h.server.url}/api/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "sentry",
          transport: "stdio",
          command: "broken",
          exposure: "direct",
          replace: true,
        }),
      });
      expect(failedReplace.status).toBe(400);
      const docAfterRollback = JSON.parse(readFileSync(mcpPath, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
      expect(docAfterRollback.mcpServers.sentry).toEqual(initialSentry);
    } finally {
      spy.mockRestore();
    }
  });
  describe("POST /api/mcp rename", () => {
    const post = (h: ReturnType<typeof setupHarness>, body: Record<string, unknown>) =>
      fetch(`${h.server.url}/api/mcp`, {
        method: "POST",
        headers: { Origin: h.server.url, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
    const doc = (h: ReturnType<typeof setupHarness>) =>
      JSON.parse(readFileSync(join(h.agentDir, "mcp.json"), "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    const gh = { command: "gh-mcp", exposure: "direct", toolExposure: { search: "hidden" }, description: "GitHub" };

    test("renaming an MCP server replaces it in place", async () => {
      const h = setupHarness();
      writeFileSync(join(h.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { gh } }, null, 2));
      const res = await post(h, { name: "github", previousName: "gh", transport: "stdio", command: "gh-mcp", exposure: "direct", replace: true });
      expect(res.status).toBe(200);
      expect(doc(h).mcpServers).toEqual({ github: gh });
    });

    test("rename to an existing name is refused", async () => {
      const h = setupHarness();
      const a = { command: "a-mcp", exposure: "deferred" };
      const b = { command: "b-mcp", exposure: "deferred" };
      writeFileSync(join(h.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { a, b } }, null, 2));
      const res = await post(h, { name: "b", previousName: "a", transport: "stdio", command: "a-mcp", replace: true });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain('"b" already exists');
      expect(doc(h).mcpServers).toEqual({ a, b });
    });

    test("a failed rename restores the old entry", async () => {
      const h = setupHarness();
      writeFileSync(join(h.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { gh } }, null, 2));
      const orig = applyMod.applyMcp;
      let first = true;
      const spy = spyOn(applyMod, "applyMcp").mockImplementation((opts) => {
        if (first) { first = false; return { error: "simulated apply error" }; }
        return orig(opts);
      });
      try {
        const res = await post(h, { name: "github", previousName: "gh", transport: "stdio", command: "gh-mcp", exposure: "direct", replace: true });
        expect(res.status).toBe(400);
        expect(doc(h).mcpServers).toEqual({ gh });
      } finally {
        spy.mockRestore();
      }
    });

    test("rename warns about rules naming the old server", async () => {
      const h = setupHarness();
      writeFileSync(join(h.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { gh } }, null, 2));
      h.ruleFile.append(["mcp__gh__search_issues", "mcp__ghx__other"]);
      const before = readFileSync(h.rulesFile, "utf8");
      const res = await post(h, { name: "github", previousName: "gh", transport: "stdio", command: "gh-mcp", exposure: "direct", replace: true });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { warnings?: string[] };
      expect(body.warnings).toHaveLength(1);
      expect(body.warnings![0]).toContain("mcp__gh__search_issues");
      expect(readFileSync(h.rulesFile, "utf8")).toBe(before);
    });

    test("rename moves the OAuth state", async () => {
      const h = setupHarness();
      const sentry = { url: "https://mcp.sentry.dev/mcp", exposure: "deferred" };
      writeFileSync(join(h.agentDir, "mcp.json"), JSON.stringify({ mcpServers: { "my-sentry": sentry, other: { command: "x", exposure: "deferred" } } }, null, 2));
      const authFile = join(h.agentDir, "mcp-auth.json");
      const token = { serverUrl: "https://mcp.sentry.dev/mcp", tokens: { access_token: "t" } };
      const otherState = { serverUrl: "https://other.example/mcp" };
      writeFileSync(authFile, JSON.stringify({ "mcp__my_sentry|https://mcp.sentry.dev/mcp": token, "mcp__other|https://other.example/mcp": otherState }, null, 2));
      const res = await post(h, { name: "sentry", previousName: "my-sentry", transport: "http", url: "https://mcp.sentry.dev/mcp", exposure: "deferred", replace: true });
      expect(res.status).toBe(200);
      expect(JSON.parse(readFileSync(authFile, "utf8"))).toEqual({
        "mcp__sentry|https://mcp.sentry.dev/mcp": token,
        "mcp__other|https://other.example/mcp": otherState,
      });
    });
  });
});
