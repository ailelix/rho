import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig, type RhoConfig } from "../../src/config/load.ts";
import { createNoteIndex, noteMarkers, recaller } from "../../src/memory/notes.ts";
import { parseModelRef } from "../../src/models/ref.ts";
import { resolveRoles, unaliasRoles } from "../../src/models/roles.ts";
import { createModelRuntime, writeModelsJson } from "../../src/models/runtime.ts";
import { RoleReflector } from "../../src/reflect/reflect.ts";
import { buildView } from "../../src/reflect/view.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import type { Place } from "../../src/gateway/platform.ts";
import { Router } from "../../src/gateway/router.ts";
import { applyLiveConfig, createGatewayLiveHooks, type LiveTarget } from "../../src/app/live-config.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import { createSettingsHandler, type SettingsSnapshot } from "../../src/web/settings.ts";
import { WebServer } from "../../src/web/server.ts";
import { FakeAgent, memSessions, recorder } from "../fakes.ts";
import type { Logger } from "../../src/log.ts";

const EXAMPLE_TOML = readFileSync(join(import.meta.dir, "../../example.toml"), "utf8");

function makeConfig(): RhoConfig {
  return parseConfig(EXAMPLE_TOML, { DISCORD_BOT_TOKEN: "tok" }, "/tmp/rho/config.toml");
}

function makeTarget(cfg: RhoConfig, hooks: LiveTarget["hooks"] = {}) {
  const levels: string[] = [];
  const ruleCalls: RhoConfig["approval"][] = [];
  const log = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    setLevel: (l: string) => levels.push(l),
  } as unknown as Logger;
  const target: LiveTarget = {
    cfg,
    log,
    approvals: { setConfigRules: (c) => ruleCalls.push(c) },
    hooks,
  };
  return { target, levels, ruleCalls };
}

describe("applyLiveConfig", () => {
  test("writes shared values into target.cfg and leaves other fields untouched", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.runs.maxTurns = 77;
    next.approval.mode = "auto";
    next.memory.nudgeEveryTurns = 9;
    next.runs.maxMinutes = 999; // not listed in `live`, so must stay untouched

    const { target } = makeTarget(cfg);
    const res = await applyLiveConfig(
      target,
      next,
      [
        { key: "runs.max_turns", how: "shared" },
        { key: "approval.mode", how: "shared" },
        { key: "memory.nudge_every_turns", how: "shared" },
      ],
      {},
    );

    expect(res.failed).toEqual([]);
    expect(cfg.runs.maxTurns).toBe(77);
    expect(cfg.approval.mode).toBe("auto");
    expect(cfg.memory.nudgeEveryTurns).toBe(9);
    expect(cfg.runs.maxMinutes).toBe(20);
  });

  test("log.level calls target.log.setLevel and updates cfg.log.level", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.log.level = "debug";
    const { target, levels } = makeTarget(cfg);

    const res = await applyLiveConfig(target, next, [{ key: "log.level", how: "log" }], {});
    expect(res.failed).toEqual([]);
    expect(levels).toEqual(["debug"]);
    expect(cfg.log.level).toBe("debug");
  });

  test("approval.deny calls setConfigRules with the new lists and updates cfg.approval", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.approval.deny = ["Bash(rm -rf*)"];
    const { target, ruleCalls } = makeTarget(cfg);

    const res = await applyLiveConfig(target, next, [{ key: "approval.deny", how: "approvalRules" }], {});
    expect(res.failed).toEqual([]);
    expect(ruleCalls).toHaveLength(1);
    expect(ruleCalls[0]!.deny).toEqual(["Bash(rm -rf*)"]);
    expect(cfg.approval.deny).toEqual(["Bash(rm -rf*)"]);
  });

  test("a hook that throws reports failed keys while other keys still apply", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    next.runs.maxTurns = 33;
    next.roles.default = { model: "openai/gpt-4o", fallback: [] };
    const { target } = makeTarget(cfg, {
      roles: async () => {
        throw new Error("unknown model openai/gpt-4o");
      },
    });

    const res = await applyLiveConfig(
      target,
      next,
      [
        { key: "runs.max_turns", how: "shared" },
        { key: "roles.default", how: "roles" },
      ],
      {},
    );
    expect(cfg.runs.maxTurns).toBe(33);
    expect(res.failed).toEqual([{ key: "roles.default", error: "unknown model openai/gpt-4o" }]);
  });

  test("missing roles/models/providerKey hook reports not live in this process", async () => {
    const cfg = makeConfig();
    const next = makeConfig();
    const { target } = makeTarget(cfg);
    const res = await applyLiveConfig(target, next, [{ key: "roles.default", how: "roles" }], {});
    expect(res.failed).toEqual([{ key: "roles.default", error: "not live in this process" }]);
  });
});

describe("live readers with cfg getters", () => {
  test("recall follows cfg.memory.injectMaxNotes live", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-live-recall-"));
    try {
      for (const slug of ["n1", "n2", "n3"]) {
        writeFileSync(join(dir, `${slug}.md`), `---\nkeywords: [topic]\n---\n# ${slug}\nbody\n`);
      }
      const cfg = makeConfig();
      cfg.memory.injectMaxNotes = 3;
      cfg.memory.genericShare = 1;
      const index = createNoteIndex(dir);
      const recall = recaller(index, {
        get maxNotes() { return cfg.memory.injectMaxNotes; },
        get maxBytes() { return cfg.memory.injectMaxBytes; },
        get genericShare() { return cfg.memory.genericShare; },
      });

      expect(noteMarkers(recall("topic") ?? "")).toHaveLength(3);

      const next = makeConfig();
      next.memory.injectMaxNotes = 1;
      const { target } = makeTarget(cfg);
      await applyLiveConfig(target, next, [{ key: "memory.inject_max_notes", how: "recall" }], {});

      expect(noteMarkers(recall("topic") ?? "")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("RoleReflector timeout follows cfg.reflect.timeoutSeconds live", async () => {
    const cfg = makeConfig();
    cfg.reflect.timeoutSeconds = 10;
    const runtime = {
      getModel: () => ({ provider: "r", id: "m", name: "m", reasoning: false, input: ["text"] }),
    } as unknown as ModelRuntime;
    const reflector = new RoleReflector(
      runtime,
      parseModelRef("r/m"),
      () => new Promise<AssistantMessage>(() => {}),
      () => cfg.reflect.timeoutSeconds * 1000,
    );

    const next = makeConfig();
    next.reflect.timeoutSeconds = 0.02;
    const { target } = makeTarget(cfg);
    await applyLiveConfig(target, next, [{ key: "reflect.timeout_seconds", how: "reflect" }], {});

    const t0 = Date.now();
    const verdict = await reflector.review(buildView({ ownerText: "hi", reply: "hello", items: [], turns: 1, maxChars: 8000 }));
    expect(verdict).toEqual({ kind: "ok" });
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe("gateway live hooks for providerKey, models, and roles", () => {
  const quietLog = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} } as unknown as Logger;

  test("providerKey hook calls setRuntimeApiKey on save and removeRuntimeApiKey on remove", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-live-keys-"));
    try {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const configFile = join(dir, "config.toml");
      const envFile = join(dir, ".env");
      writeFileSync(
        configFile,
        '[general]\ntimezone = "UTC"\n[web]\nenabled = true\nlisten = "127.0.0.1:0"\n[roles]\ndefault = "anthropic/claude-sonnet-4-5"\n',
      );
      writeFileSync(envFile, "OPENAI_API_KEY=sk-init\n");
      const env: Record<string, string | undefined> = { HOME: dir, OPENAI_API_KEY: "sk-init" };
      const cfg = parseConfig(readFileSync(configFile, "utf8"), env, configFile);
      await writeModelsJson(agentDir, cfg.providers, cfg.models);
      const runtime = await createModelRuntime(agentDir);
      const roles = resolveRoles(cfg.roles);
      let refreshed = 0;
      const hooks = createGatewayLiveHooks({
        cfg,
        agentDir,
        runtime,
        roles,
        catalog: { refresh: async () => { refreshed++; } },
        log: quietLog,
      });

      const db = openDb(join(dir, "rho.db"));
      const sessions = new WebSessionStore(db);
      const handler = createSettingsHandler({
        configFile,
        envFile,
        agentDir,
        runtime,
        env,
        webSessions: sessions,
        onConfigChanged: (next, live, nextEnv) =>
          applyLiveConfig({ cfg, log: quietLog, approvals: { setConfigRules() {} }, hooks }, next, live, nextEnv),
      });
      const server = new WebServer({
        web: { enabled: true, listen: "127.0.0.1:0", hostname: "127.0.0.1", port: 0, trustedLan: [], trustedProxies: [], hosts: [] },
        sessions,
        onApi: (ctx) => handler(ctx),
      });
      server.start();
      try {
        const headers = { Origin: server.url, "Content-Type": "application/json" };
        // Remove OPENAI_API_KEY via settings API -> removeRuntimeApiKey
        const remRes = await fetch(`${server.url}/api/settings/providers/remove`, {
          method: "POST",
          headers,
          body: JSON.stringify({ id: "openai" }),
        });
        expect(remRes.status).toBe(200);
        const remSnap = (await remRes.json()) as SettingsSnapshot;
        expect(remSnap.pendingRestart).toEqual([]);
        expect(remSnap.appliedLive).toContain("env.OPENAI_API_KEY");
        expect(remSnap.providers.builtins.find((b) => b.id === "openai")?.configured).toBe(false);
        expect(runtime.getProviderAuthStatus("openai").configured).toBe(false);

        // Add OPENAI_API_KEY back -> setRuntimeApiKey
        const putRes = await fetch(`${server.url}/api/settings/providers`, {
          method: "PUT",
          headers,
          body: JSON.stringify({ secrets: { OPENAI_API_KEY: "sk-new-live" } }),
        });
        expect(putRes.status).toBe(200);
        const putSnap = (await putRes.json()) as SettingsSnapshot;
        expect(putSnap.pendingRestart).toEqual([]);
        expect(putSnap.appliedLive).toEqual(["env.OPENAI_API_KEY"]);
        expect(runtime.getProviderAuthStatus("openai").configured).toBe(true);
        expect((await runtime.getAuth("openai"))?.auth.apiKey).toBe("sk-new-live");
        expect(refreshed).toBe(0);
      } finally {
        await server.stop();
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("models hook refreshes runtime and catalog when custom provider and model are added", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-live-models-"));
    try {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const cfg = makeConfig();
      await writeModelsJson(agentDir, cfg.providers, cfg.models);
      const runtime = await createModelRuntime(agentDir);
      const roles = resolveRoles(cfg.roles);
      let refreshCalls = 0;
      const hooks = createGatewayLiveHooks({
        cfg,
        agentDir,
        runtime,
        roles,
        catalog: { refresh: async (force?: boolean) => { if (force) refreshCalls++; } },
        log: quietLog,
      });

      const next = makeConfig();
      next.providers.myllm = { baseUrl: "https://llm.example.com/v1", api: "openai-completions", apiKeyEnv: "MYLLM_KEY" };
      next.models["myllm/qwen3"] = { contextWindow: 32768, vision: false };
      await writeModelsJson(agentDir, next.providers, next.models);

      const res = await applyLiveConfig(
        { cfg, log: quietLog, approvals: { setConfigRules() {} }, hooks },
        next,
        [
          { key: "providers.myllm", how: "models" },
          { key: "models.myllm/qwen3", how: "models" },
        ],
        {},
      );
      expect(res.failed).toEqual([]);
      expect(runtime.getProviders().some((p) => p.id === "myllm")).toBe(true);
      expect(runtime.getModels("myllm").map((m) => m.id)).toContain("qwen3");
      expect(refreshCalls).toBe(1);
      expect(cfg.providers.myllm?.baseUrl).toBe("https://llm.example.com/v1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("roles hook updates role objects in place; new sessions use new default while open sessions keep theirs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-live-roles-"));
    try {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const cfg = makeConfig();
      cfg.roles = {
        default: { model: "anthropic/claude-sonnet-4-5", fallback: [] },
        compact: { model: "@default", fallback: [] },
        reflect: { model: "anthropic/claude-sonnet-4-5", fallback: [] },
      };
      await writeModelsJson(agentDir, cfg.providers, cfg.models);
      const runtime = await createModelRuntime(agentDir);
      const roles = resolveRoles(cfg.roles);
      const defaultRole = roles.get("default")!;
      const compactRole = roles.get("compact")!;
      const hooks = createGatewayLiveHooks({
        cfg,
        agentDir,
        runtime,
        roles,
        catalog: { refresh: async () => {} },
        log: quietLog,
      });

      const store = memSessions();
      const openCalls: { key: string; model: string }[] = [];
      const router = new Router({
        store,
        open: async (r) => {
          openCalls.push({ key: r.place().key, model: `${r.model.provider}/${r.model.model}` });
          const a = new FakeAgent();
          a.replyWith("ok");
          return a;
        },
        outgoingFor: () => recorder(),
        defaultRole,
        runs: cfg.runs,
        sessions: cfg.sessions,
        commands: new CommandRegistry(),
        log: quietLog,
      });

      const p1: Place = { platform: "discord", key: "c1", title: "t1" };
      const p2: Place = { platform: "discord", key: "c2", title: "t2" };
      await router.message(p1, recorder(), "hello");
      await router.whenIdle(p1);
      expect(openCalls).toEqual([{ key: "c1", model: "anthropic/claude-sonnet-4-5" }]);

      // Update default role to openai/gpt-4o
      const next = makeConfig();
      next.roles = {
        default: { model: "openai/gpt-4o", fallback: [] },
        compact: { model: "@default", fallback: [] },
        reflect: { model: "openai/gpt-4o", fallback: [] },
      };
      const res = await applyLiveConfig(
        { cfg, log: quietLog, approvals: { setConfigRules() {} }, hooks },
        next,
        [{ key: "roles.default", how: "roles" }, { key: "roles.compact", how: "roles" }, { key: "roles.reflect", how: "roles" }],
        {},
      );
      expect(res.failed).toEqual([]);
      expect(defaultRole.primary).toEqual({ provider: "openai", model: "gpt-4o" });
      expect(compactRole.primary).toEqual({ provider: "openai", model: "gpt-4o" });

      // Existing open session on p1 keeps its agent (does not reopen)
      await router.message(p1, recorder(), "still open");
      await router.whenIdle(p1);
      expect(openCalls).toHaveLength(1);

      // New session on p2 opens with the new default model
      await router.message(p2, recorder(), "fresh");
      await router.whenIdle(p2);
      expect(openCalls[1]).toEqual({ key: "c2", model: "openai/gpt-4o" });

      // Invalid role model fails cleanly and leaves defaultRole intact
      const bad = makeConfig();
      bad.roles = { default: { model: "nonexistent/model", fallback: [] } };
      const badRes = await applyLiveConfig(
        { cfg, log: quietLog, approvals: { setConfigRules() {} }, hooks },
        bad,
        [{ key: "roles.default", how: "roles" }],
        {},
      );
      expect(badRes.failed).toHaveLength(1);
      expect(badRes.failed[0]!.key).toBe("roles.default");
      expect(defaultRole.primary).toEqual({ provider: "openai", model: "gpt-4o" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("roles hook with roles that fall back to default", () => {
  const quietLog = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} } as unknown as Logger;

  test("giving a previously unset role its own model leaves default and the other roles alone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-live-roles-"));
    try {
      const agentDir = join(dir, "agent");
      mkdirSync(agentDir, { recursive: true });
      const text = (roles: string) =>
        `[general]\ntimezone = "UTC"\n[web]\nenabled = true\nlisten = "127.0.0.1:0"\n[roles]\n${roles}\n`;
      const env = { HOME: dir, ANTHROPIC_API_KEY: "sk-ant-test" };
      const cfg = parseConfig(text('default = "anthropic/claude-sonnet-4-5"'), env, join(dir, "config.toml"));
      await writeModelsJson(agentDir, cfg.providers, cfg.models);
      const runtime = await createModelRuntime(agentDir);
      const roles = unaliasRoles(resolveRoles(cfg.roles));
      const defaultRole = roles.get("default")!;
      const compactRole = roles.get("compact")!;
      const hooks = createGatewayLiveHooks({ cfg, agentDir, runtime, roles, catalog: { refresh: async () => {} }, log: quietLog });

      const next = parseConfig(
        text('default = "anthropic/claude-sonnet-4-5"\nplan = "anthropic/claude-sonnet-4-6"'),
        env,
        join(dir, "config.toml"),
      );
      await hooks.roles!(next, ["roles.plan"], env);

      expect(defaultRole.primary.model).toBe("claude-sonnet-4-5");
      expect(compactRole.primary.model).toBe("claude-sonnet-4-5");
      expect(roles.get("default")).toBe(defaultRole);
      expect(roles.get("plan")!.primary.model).toBe("claude-sonnet-4-6");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
