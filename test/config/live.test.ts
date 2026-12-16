import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConfig, type RhoConfig } from "../../src/config/load.ts";
import { classifyChanges, configChanges, envChanges, LIVE_KEYS } from "../../src/config/live.ts";

const EXAMPLE_TOML = readFileSync(join(import.meta.dir, "../../example.toml"), "utf8");

function makeConfig(overrides?: string): RhoConfig {
  const toml = overrides ? `${EXAMPLE_TOML}\n${overrides}\n` : EXAMPLE_TOML;
  return parseConfig(toml, { DISCORD_BOT_TOKEN: "tok" }, "/tmp/rho/config.toml");
}

function resolveDotted(cfg: RhoConfig, key: string): unknown {
  const toCamel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
  const parts = key.split(".");
  if (parts[0] === "general" && parts[1] === "timezone") return cfg.timezone;
  let cur: unknown = cfg;
  for (const p of parts) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[toCamel(p)];
  }
  return cur;
}

describe("configChanges", () => {
  test("identical configs produce no changes", () => {
    const a = makeConfig();
    const b = makeConfig();
    expect(configChanges(a, b)).toEqual([]);
  });

  test("reports snake_case dotted keys, general.timezone, and whole arrays", () => {
    const prev = makeConfig();
    const next = makeConfig();
    next.runs.maxTurns = 50;
    next.timezone = "UTC";
    next.approval.allow = ["Bash(ls*)"];
    expect(configChanges(prev, next)).toEqual([
      "approval.allow",
      "general.timezone",
      "runs.max_turns",
    ]);
  });

  test("reports named entries for providers, roles, models, platforms, acp, a2a", () => {
    const prev = makeConfig();
    const next = makeConfig();
    next.providers.myllm = { baseUrl: "https://llm.example.com/v1", api: "openai-completions" };
    next.roles.default = { model: "anthropic/claude-sonnet-4-5", fallback: [] };
    next.models["myllm/qwen3"] = { contextWindow: 32768 };
    next.platforms.discord!.channels = ["123"];
    next.acp.agents.claude = { command: "claude-code-acp", args: [], env: {} };
    next.a2a.agents.peer = { url: "https://peer.example.com" };
    expect(configChanges(prev, next)).toEqual([
      "a2a.agents.peer",
      "acp.agents.claude",
      "models.myllm/qwen3",
      "platforms.discord",
      "providers.myllm",
      "roles.default",
    ]);
  });

  test("ignores derived fields like paths, dotenvNames, and env-resolved tokens", () => {
    const prev = makeConfig();
    const next = makeConfig();
    next.paths.dataDir = "/other/data";
    next.dotenvNames = ["FOO"];
    next.platforms.discord!.token = "different";
    prev.platforms.qq = {
      enabled: true,
      appId: "app",
      appSecretEnv: "CUSTOM_QQ_SECRET",
      appSecret: "old-secret",
      ownerId: "owner",
      groupOwnerIds: [],
      groups: [],
    };
    next.platforms.qq = { ...prev.platforms.qq, appSecret: "new-secret" };
    next.web.credentials = { user: "a", password: "b" };
    expect(configChanges(prev, next)).toEqual([]);
  });
});

describe("envChanges", () => {
  test("reports added, changed, and removed variables sorted", () => {
    expect(envChanges({ A: "1", B: "2", D: "4" }, { A: "1", B: "3", C: "x" })).toEqual([
      "env.B",
      "env.C",
      "env.D",
    ]);
  });
});

describe("classifyChanges and LIVE_KEYS", () => {
  test("classifies live config keys, provider keys, and restart-only keys", () => {
    const res = classifyChanges(
      [
        "runs.max_turns",
        "general.timezone",
        "approval.deny",
        "roles.plan",
        "env.OPENAI_API_KEY",
        "env.BRAVE_API_KEY",
        "env.RHO_WEB_USER",
      ],
      (n) => n === "OPENAI_API_KEY",
    );
    expect(res.live).toEqual([
      { key: "runs.max_turns", how: "shared" },
      { key: "approval.deny", how: "approvalRules" },
      { key: "roles.plan", how: "roles" },
      { key: "env.OPENAI_API_KEY", how: "providerKey" },
      { key: "env.RHO_WEB_USER", how: "webCredentials" },
    ]);
    expect(res.restart).toEqual(["env.BRAVE_API_KEY", "general.timezone"]);
  });

  test("approval.cron_timeout_seconds is a live approvalTimeout key", () => {
    expect(LIVE_KEYS["approval.cron_timeout_seconds"]).toBe("approvalTimeout");
    const prev = makeConfig();
    const next = makeConfig();
    next.approval.cronTimeoutSeconds = 3600;
    const changes = configChanges(prev, next);
    expect(changes).toEqual(["approval.cron_timeout_seconds"]);
    expect(classifyChanges(changes, () => false)).toEqual({
      live: [{ key: "approval.cron_timeout_seconds", how: "approvalTimeout" }],
      restart: [],
    });
  });

  test("every non-pattern, non-env key in LIVE_KEYS exists in RhoConfig", () => {
    const cfg = makeConfig();
    for (const key of Object.keys(LIVE_KEYS)) {
      if (key.endsWith(".*") || key.startsWith("env.")) continue;
      expect(resolveDotted(cfg, key)).not.toBeUndefined();
    }
  });
});
