import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { loadDotenv, parseConfig, type RhoConfig, type WebConfig } from "../../src/config/load.ts";
import type { LiveHow } from "../../src/config/live.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import { WebServer } from "../../src/web/server.ts";
import { createSettingsHandler, type SettingsHandlerDeps, type SettingsSnapshot } from "../../src/web/settings.ts";

function fakeRuntime(opts: { oauthPrompt?: boolean; staleEnv?: string[]; storedKey?: string[] } = {}): ModelRuntime & { loggedOut: string[] } {
  const loggedOut: string[] = [];
  const models = [
    { provider: "anthropic", id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", reasoning: true, input: ["text", "image"] },
    { provider: "openai", id: "gpt-4o", name: "GPT-4o", reasoning: false, input: ["text", "image"] },
  ];
  return {
    listModels: () => models,
    getModels: (p: string) => models.filter((m) => m.provider === p),
    getProviders: () => [
      {
        id: "anthropic",
        name: "Anthropic",
        auth: { oauth: { name: "OAuth" }, apiKey: { name: "API key", envVar: "ANTHROPIC_API_KEY" } },
      },
      {
        id: "openai",
        name: "OpenAI",
        auth: { apiKey: { name: "API key", envVar: "OPENAI_API_KEY" } },
      },
      // Like pi's real providers: no envVar on the auth entry; the name comes from pi-ai's env key table.
      { id: "groq", name: "Groq", auth: { apiKey: { name: "Groq API key" } } },
      // Ambient credentials (AWS profile/role): pi-ai lists no key variable for it.
      { id: "amazon-bedrock", name: "Amazon Bedrock", auth: { apiKey: { name: "AWS credentials" } } },
    ],
    getProvider: (id: string) => {
      if (id === "anthropic") {
        return {
          id: "anthropic",
          name: "Anthropic",
          auth: {
            oauth: { name: "OAuth", login: async () => ({}) },
            apiKey: { name: "API key", envVar: "ANTHROPIC_API_KEY" },
          },
        };
      }
      if (id === "openai") {
        return { id: "openai", name: "OpenAI", auth: { apiKey: { name: "API key", envVar: "OPENAI_API_KEY" } } };
      }
      return undefined;
    },
    getProviderAuthStatus: (id: string) =>
      id === "anthropic" && !loggedOut.includes(id)
        ? { configured: true, source: "stored" }
        : opts.staleEnv?.includes(id)
          ? { configured: true, source: "environment" }
          : opts.storedKey?.includes(id) && !loggedOut.includes(id)
            ? { configured: true, source: "stored" }
            : { configured: false },
    loggedOut,
    logout: async (id: string) => {
      loggedOut.push(id);
    },
    hasAuth: (id: string) => id === "anthropic",
    getModelLevels: () => ["low", "medium", "high"],
    login: async (provider: string, _type: string, interaction: {
      notify(e: { type: string; url?: string; instructions?: string }): void;
      prompt(p: { type: string; message: string }): Promise<string>;
    }) => {
      interaction.notify({
        type: "auth_url",
        url: `https://auth.example.com/${provider}`,
        instructions: "Paste the code shown after authorizing.",
      });
      if (opts.oauthPrompt) {
        const code = await interaction.prompt({ type: "manual_code", message: "Authorization code" });
        if (code !== "good-code") throw new Error("Unexpected code");
      }
      return { kind: "oauth", access: "tok" } as never;
    },
  } as unknown as ModelRuntime & { loggedOut: string[] };
}

describe("web settings I API", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  function setupHarness(
    runtimeOpts: {
      oauthPrompt?: boolean;
      staleEnv?: string[];
      storedKey?: string[];
      onConfigChanged?: SettingsHandlerDeps["onConfigChanged"];
    } = {},
  ) {
    const root = mkdtempSync(join(tmpdir(), "rho-web-settings1-"));
    const agentDir = join(root, "agent");
    mkdirSync(agentDir, { recursive: true });
    const configFile = join(root, "config.toml");
    const envFile = join(root, ".env");

    writeFileSync(
      configFile,
      [
        "[general]",
        'timezone = "UTC"',
        "",
        "[web]",
        "enabled = true",
        'listen = "127.0.0.1:0"',
        "",
        "[roles]",
        'default = "anthropic/claude-sonnet-4-5"',
        'smol = "@default"',
        "",
      ].join("\n"),
    );
    writeFileSync(
      envFile,
      [
        "ANTHROPIC_API_KEY=sk-ant-super-secret",
        "RHO_WEB_USER=alice",
        "RHO_WEB_PASSWORD=very-secret-pass",
        "BRAVE_API_KEY=brave-secret-123",
        "A2A_TOKEN=test-a2a-token",
      ].join("\n") + "\n",
    );

    const db = openDb(join(root, "rho.db"));
    const sessions = new WebSessionStore(db);
    let restarted = 0;
    const catalogCalls: string[] = [];

    let server!: WebServer;
    const runtime = fakeRuntime(runtimeOpts);
    const env: Record<string, string | undefined> = {
      HOME: root,
      ANTHROPIC_API_KEY: "sk-ant-super-secret",
      RHO_WEB_USER: "alice",
      RHO_WEB_PASSWORD: "very-secret-pass",
      BRAVE_API_KEY: "brave-secret-123",
      A2A_TOKEN: "test-a2a-token",
    };
    const handler = createSettingsHandler({
      configFile,
      envFile,
      agentDir,
      runtime,
      catalog: {
        fresh: async (o) => {
          catalogCalls.push(o?.force ? "force" : "fresh");
          return [{ id: "relay", name: "relay", custom: true, models: [{ id: "m", ref: "relay/m" }] }];
        },
      },
      env,
      webSessions: sessions,
      onWebCredentialsChanged: () => server.closeAuthenticatedSockets(),
      onRestart: async () => {
        restarted++;
      },
      ...(runtimeOpts.onConfigChanged ? { onConfigChanged: runtimeOpts.onConfigChanged } : {}),
    });

    const webCfg: WebConfig = {
      enabled: true,
      listen: "127.0.0.1:0",
      hostname: "127.0.0.1",
      port: 0,
      trustedProxies: [],
      trustedLan: [],
      hosts: [],
    };
    server = new WebServer({
      web: webCfg,
      sessions,
      onApi: (ctx) => handler(ctx),
    });
    server.start();

    cleanups.push(async () => {
      await server.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    return {
      root,
      configFile,
      envFile,
      agentDir,
      server,
      sessions,
      getRestarted: () => restarted,
      catalogCalls,
      env,
      runtime,
    };
  }

  test("GET /api/models returns the catalog's lists; ?refresh=1 forces a fetch", async () => {
    const h = setupHarness();
    const res = await fetch(`${h.server.url}/api/models`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { providers: { id: string }[] }).providers.map((p) => p.id)).toEqual(["relay"]);
    await fetch(`${h.server.url}/api/models?refresh=1`);
    expect(h.catalogCalls).toEqual(["fresh", "force"]);
  });

  test("GET /api/settings exposes config structure and booleans without leaking secrets", async () => {
    const h = setupHarness();
    const res = await fetch(`${h.server.url}/api/settings`);
    expect(res.status).toBe(200);
    const bodyText = await res.text();
    expect(bodyText).not.toContain("sk-ant-super-secret");
    expect(bodyText).not.toContain("very-secret-pass");
    expect(bodyText).not.toContain("brave-secret-123");

    const data = JSON.parse(bodyText) as {
      restartRequired: boolean;
      web: { hasCredentials: boolean; listen: string };
      general: { timezone: string };
      roles: { entries: { name: string }[] };
    };
    expect(data.restartRequired).toBe(false);
    expect(data.web.hasCredentials).toBe(true);
    expect(data.general.timezone).toBe("UTC");
    expect(data.roles.entries.some((r) => r.name === "default")).toBe(true);
  });

  test("PUT endpoints persist general, roles, providers/models, write-only .env secrets, and mark restartRequired", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    // General + write-only search secret
    const genRes = await fetch(`${h.server.url}/api/settings/general`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        timezone: "Asia/Shanghai",
        runs: { maxTurns: 50, maxMinutes: 15, progressEvery: 5, progress: "detailed", cleanupProgress: true, busyInput: "queue" },
        sessions: { idleDisposeMinutes: 45, compactAt: 0.6 },
        goal: { maxRounds: 12, maxHours: 2.5 },
        search: { provider: "brave", apiKeyEnv: "BRAVE_API_KEY", apiKeyValue: "new-brave-key" },
      }),
    });
    expect(genRes.status).toBe(200);
    expect(((await genRes.json()) as { restartRequired: boolean }).restartRequired).toBe(true);

    // Roles + validation rejection on cycle
    const badRole = await fetch(`${h.server.url}/api/settings/roles`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        roles: { default: "openai/gpt-4o", smol: "@plan", plan: "@smol" },
      }),
    });
    expect(badRole.status).toBe(400);

    // default names a model, never another role: neither as its model nor in its fallback
    for (const def of ["@smol", { model: "openai/gpt-4o", fallback: ["@smol"] }]) {
      const res = await fetch(`${h.server.url}/api/settings/roles`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ roles: { default: def, smol: "openai/gpt-4o-mini" } }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain("roles.default must name a model");
    }

    const goodRole = await fetch(`${h.server.url}/api/settings/roles`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        roles: {
          default: { model: "openai/gpt-4o", fallback: ["anthropic/claude-sonnet-4-5"] },
          smol: "@default",
          reflect: { model: "anthropic/claude-sonnet-4-5:high", fallback: ["@default"] },
        },
      }),
    });
    expect(goodRole.status).toBe(200);

    // Custom provider + model override + write-only API key
    const provRes = await fetch(`${h.server.url}/api/settings/providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        providers: {
          myllm: { baseUrl: "https://llm.example.com/v1", api: "openai-completions", apiKeyEnv: "MYLLM_KEY" },
        },
        models: {
          "myllm/qwen3": { contextWindow: 32768, vision: false },
        },
        secrets: {
          MYLLM_KEY: "myllm-secret-value",
        },
      }),
    });
    expect(provRes.status).toBe(200);

    const envAfter: Record<string, string | undefined> = {};
    loadDotenv(h.envFile, envAfter);
    const parsed = parseConfig(readFileSync(h.configFile, "utf8"), envAfter, h.configFile);
    expect(parsed.timezone).toBe("Asia/Shanghai");
    expect(parsed.runs.maxTurns).toBe(50);
    expect(parsed.runs.busyInput).toBe("queue");
    expect(parsed.runs.progress).toBe("detailed");
    expect(parsed.sessions.compactAt).toBe(0.6);
    expect(parsed.goal).toEqual({ maxRounds: 12, maxHours: 2.5 });
    expect(parsed.search?.provider).toBe("brave");
    expect(parsed.providers.myllm?.baseUrl).toBe("https://llm.example.com/v1");
    expect(parsed.models["myllm/qwen3"]?.contextWindow).toBe(32768);
    expect(readFileSync(h.envFile, "utf8")).toContain("BRAVE_API_KEY=new-brave-key");
    expect(readFileSync(h.envFile, "utf8")).toContain("MYLLM_KEY=myllm-secret-value");

    // Existing headers on provider and omitted vision on model are preserved
    writeFileSync(
      h.configFile,
      readFileSync(h.configFile, "utf8") +
        `\n[providers.myllm.headers]\n"X-Custom" = "yes"\n\n[models."myllm/plain"]\ncontext_window = 16384\n`,
    );
    const resKeep = await fetch(`${h.server.url}/api/settings/providers`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        providers: { myllm: { baseUrl: "https://llm2.example.com/v1", api: "openai-completions", apiKeyEnv: "MYLLM_KEY" } },
        models: { "myllm/plain": { contextWindow: 16384 } },
      }),
    });
    expect(resKeep.status).toBe(200);
    const env2: Record<string, string | undefined> = {};
    loadDotenv(h.envFile, env2);
    const parsed2 = parseConfig(readFileSync(h.configFile, "utf8"), env2, h.configFile);
    expect(parsed2.providers.myllm?.headers).toEqual({ "X-Custom": "yes" });
    expect(parsed2.models["myllm/plain"]?.vision).toBeUndefined();
  });

  test("PUT /api/settings/platforms round-trips Discord, toggles enabled, keeps tokens write-only, and removes with null", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };
    const put = (payload: Record<string, unknown>) => fetch(`${h.server.url}/api/settings/platforms`, {
      method: "PUT", headers, body: JSON.stringify(payload),
    });

    // Save Discord with homeChannel and a write-only token.
    const r1 = await put({
      discord: { enabled: true, ownerId: "123", channels: ["111", "222"], homeChannel: "dm", tokenEnv: "DISCORD_BOT_TOKEN", tokenValue: "super-secret-discord-token" },
    });
    expect(r1.status).toBe(200);
    const body1 = await r1.text();
    expect(body1).not.toContain("super-secret-discord-token");
    const snap1 = JSON.parse(body1) as { platforms: { discord: { enabled: boolean; ownerId: string; channels: string[]; homeChannel: string; tokenEnv: string; hasToken: boolean } | null } };
    expect(snap1.platforms.discord).toEqual({
      enabled: true,
      ownerId: "123",
      channels: ["111", "222"],
      homeChannel: "dm",
      tokenEnv: "DISCORD_BOT_TOKEN",
      hasToken: true,
    });
    expect(readFileSync(h.envFile, "utf8")).toContain("DISCORD_BOT_TOKEN=super-secret-discord-token");
    expect(parseConfig(readFileSync(h.configFile, "utf8"), { HOME: h.root }, h.configFile).platforms.discord?.homeChannel).toBe("dm");

    // Disable keeps the table; empty homeChannel clears home_channel.
    const r2 = await put({
      discord: { enabled: false, ownerId: "123", channels: [], homeChannel: "", tokenEnv: "DISCORD_BOT_TOKEN" },
    });
    expect(r2.status).toBe(200);
    const snap2 = (await r2.json()) as { platforms: { discord: { enabled: boolean; homeChannel: string } | null } };
    expect(snap2.platforms.discord?.enabled).toBe(false);
    expect(snap2.platforms.discord?.homeChannel).toBe("");
    expect(readFileSync(h.configFile, "utf8")).not.toContain("home_channel");

    // null removes the table completely.
    const r3 = await put({ discord: null });
    expect(r3.status).toBe(200);
    const snap3 = (await r3.json()) as { platforms: { discord: unknown } };
    expect(snap3.platforms.discord).toBeNull();
    expect(readFileSync(h.configFile, "utf8")).not.toContain("[platforms.discord]");

    // Telegram, Slack and Matrix all round-trip with write-only tokens never returned.
    const rAll = await put({
      telegram: { enabled: true, ownerId: "12345", chats: ["-1001"], homeChannel: "dm", tokenEnv: "TELEGRAM_BOT_TOKEN", tokenValue: "tg-secret-val" },
      slack: {
        enabled: true,
        ownerId: "U0123",
        channels: ["C01"],
        homeChannel: "dm",
        botTokenEnv: "SLACK_BOT_TOKEN",
        botTokenValue: "xoxb-secret-val",
        appTokenEnv: "SLACK_APP_TOKEN",
        appTokenValue: "xapp-secret-val",
      },
      matrix: {
        enabled: true,
        homeserver: "https://matrix.example.org",
        ownerId: "@you:example.org",
        rooms: ["!r1:example.org"],
        homeChannel: "dm",
        accessTokenEnv: "MATRIX_ACCESS_TOKEN",
        accessTokenValue: "mx-secret-val",
      },
    });
    expect(rAll.status).toBe(200);
    const bodyAll = await rAll.text();
    expect(bodyAll).not.toContain("tg-secret-val");
    expect(bodyAll).not.toContain("xoxb-secret-val");
    expect(bodyAll).not.toContain("xapp-secret-val");
    expect(bodyAll).not.toContain("mx-secret-val");
    const snapAll = JSON.parse(bodyAll) as {
      platforms: {
        telegram: { ownerId: string; chats: string[]; hasToken: boolean } | null;
        slack: { ownerId: string; hasBotToken: boolean; hasAppToken: boolean } | null;
        matrix: { homeserver: string; ownerId: string; rooms: string[]; hasAccessToken: boolean } | null;
      };
    };
    expect(snapAll.platforms.telegram).toMatchObject({ ownerId: "12345", chats: ["-1001"], hasToken: true });
    expect(snapAll.platforms.slack).toMatchObject({ ownerId: "U0123", hasBotToken: true, hasAppToken: true });
    expect(snapAll.platforms.matrix).toMatchObject({ homeserver: "https://matrix.example.org", ownerId: "@you:example.org", rooms: ["!r1:example.org"], hasAccessToken: true });
  });

  test("PUT /api/settings/platforms round-trips QQ, redacts AppSecret, retains credentials and removes the table", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };
    const put = (payload: Record<string, unknown>) => fetch(`${h.server.url}/api/settings/platforms`, {
      method: "PUT", headers, body: JSON.stringify(payload),
    });
    const saved = await put({
      qq: {
        enabled: true,
        appId: "app/openid+",
        ownerId: "owner/openid+",
        groupOwnerIds: ["member-one", "member/two"],
        groups: ["group-one", "group/two"],
        homeChannel: "group/two",
        appSecretEnv: "CUSTOM_QQ_SECRET",
        appSecretValue: "qq-web-secret",
      },
    });
    expect(saved.status).toBe(200);
    const savedBody = await saved.text();
    expect(savedBody).not.toContain("qq-web-secret");
    const snap = JSON.parse(savedBody) as { platforms: { qq: unknown } };
    expect(snap.platforms.qq).toEqual({
      enabled: true,
      appId: "app/openid+",
      ownerId: "owner/openid+",
      groupOwnerIds: ["member-one", "member/two"],
      groups: ["group-one", "group/two"],
      homeChannel: "group/two",
      appSecretEnv: "CUSTOM_QQ_SECRET",
      hasAppSecret: true,
    });
    expect(readFileSync(h.envFile, "utf8")).toContain("CUSTOM_QQ_SECRET=qq-web-secret");
    const savedConfig = readFileSync(h.configFile, "utf8");
    expect(savedConfig).not.toContain("qq-web-secret");
    expect(savedConfig).not.toContain("app_secret =");

    const updated = await put({
      qq: {
        enabled: false,
        appId: "app/openid+",
        ownerId: "owner/openid+",
        groupOwnerIds: ["member-one"],
        groups: ["group-one"],
        homeChannel: "",
        appSecretEnv: "CUSTOM_QQ_SECRET",
      },
    });
    expect(updated.status).toBe(200);
    const updatedBody = await updated.text();
    expect(updatedBody).not.toContain("qq-web-secret");
    const updatedSnap = JSON.parse(updatedBody) as { platforms: { qq: { enabled: boolean; homeChannel: string; hasAppSecret: boolean } | null } };
    expect(updatedSnap.platforms.qq).toMatchObject({ enabled: false, homeChannel: "", hasAppSecret: true });
    expect(readFileSync(h.envFile, "utf8")).toContain("CUSTOM_QQ_SECRET=qq-web-secret");

    const ownerless = await put({ qq: { enabled: true, appId: "app/openid+", ownerId: "  ", appSecretEnv: "CUSTOM_QQ_SECRET" } });
    expect(ownerless.status).toBe(200);
    const ownerlessSnap = await ownerless.json() as { platforms: { qq: { ownerId: string } } };
    expect(ownerlessSnap.platforms.qq.ownerId).toBe("");
    expect(readFileSync(h.configFile, "utf8")).not.toMatch(/^owner_id/m);

    const removed = await put({ qq: null });
    expect(removed.status).toBe(200);
    const removedSnap = await removed.json() as { platforms: { qq: unknown } };
    expect(removedSnap.platforms.qq).toBeNull();
    expect(readFileSync(h.configFile, "utf8")).not.toContain("[platforms.qq]");
  });

  test("PUT /api/settings/platforms round-trips the A2A server and keeps its token write-only", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };
    const put = (payload: Record<string, unknown>) => fetch(`${h.server.url}/api/settings/platforms`, {
      method: "PUT", headers, body: JSON.stringify(payload),
    });

    const saved = await put({
      a2a: { enabled: true, name: "rho", description: "test", idleOffloadDays: 7, tokenEnv: "NEW_SERVER_TOKEN", tokenValue: "server-secret" },
    });
    expect(saved.status).toBe(200);
    const savedBody = await saved.text();
    expect(savedBody).not.toContain("server-secret");
    const snap = JSON.parse(savedBody) as {
      platforms: { a2a: { enabled: boolean; idleOffloadDays: number; tokenEnv: string; hasToken: boolean; agentCardUrl: string } | null };
    };
    expect(snap.platforms.a2a?.enabled).toBe(true);
    expect(snap.platforms.a2a?.idleOffloadDays).toBe(7);
    expect(snap.platforms.a2a?.tokenEnv).toBe("NEW_SERVER_TOKEN");
    expect(snap.platforms.a2a?.hasToken).toBe(true);
    expect(snap.platforms.a2a?.agentCardUrl).toContain("/.well-known/agent-card.json");
    expect(readFileSync(h.envFile, "utf8")).toContain("NEW_SERVER_TOKEN=server-secret");
    expect(readFileSync(h.configFile, "utf8")).toContain("[platforms.a2a]");

    const cleared = await put({ a2a: null });
    expect(cleared.status).toBe(200);
    const clearedSnap = await cleared.json() as { platforms: { a2a: unknown } };
    expect(clearedSnap.platforms.a2a).toBeNull();
    expect(readFileSync(h.configFile, "utf8")).not.toContain("[platforms.a2a]");
  });

  test("PUT /api/settings/acp and /api/settings/a2a round-trip agent settings without exposing tokens", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };
    const acpRes = await fetch(`${h.server.url}/api/settings/acp`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ agents: [
        { name: "kiro", command: "kiro-cli", args: ["acp"], cwd: "~/proj", env: { KIRO_MODE: "test" } },
      ] }),
    });
    expect(acpRes.status).toBe(200);
    const acpSnap = await acpRes.json() as { acp: { name: string; command: string; args: string[]; cwd: string; env: Record<string, string> }[] };
    expect(acpSnap.acp).toEqual([{ name: "kiro", command: "kiro-cli", args: ["acp"], cwd: "~/proj", env: { KIRO_MODE: "test" } }]);

    const a2aRes = await fetch(`${h.server.url}/api/settings/a2a`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        agents: [{ name: "research", url: "https://agent.example.com", tokenRef: "${NEW_A2A_TOKEN}", tokenValue: "new-secret" }],
      }),
    });
    expect(a2aRes.status).toBe(200);
    const a2aSnap = await a2aRes.json() as {
      a2a: { agents: { name: string; url: string; tokenRef: string; hasToken: boolean }[] };
    };
    expect(a2aSnap.a2a.agents).toEqual([{ name: "research", url: "https://agent.example.com", tokenRef: "${NEW_A2A_TOKEN}", hasToken: true }]);
    expect(readFileSync(h.envFile, "utf8")).toContain("NEW_A2A_TOKEN=new-secret");
    expect("server" in a2aSnap.a2a).toBe(false);

    const clearRes = await fetch(`${h.server.url}/api/settings/a2a`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ agents: [] }),
    });
    expect(clearRes.status).toBe(200);
    const cleared = await clearRes.json() as { a2a: { agents: unknown[] } };
    expect(cleared.a2a.agents).toEqual([]);
  });

  test("a legacy literal A2A token is never returned", async () => {
    const h = setupHarness();
    writeFileSync(h.configFile, `${readFileSync(h.configFile, "utf8")}
[a2a.agents.legacy]
url = "https://legacy.example.com"
token = "literal-secret-value"
`);
    const res = await fetch(`${h.server.url}/api/settings`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain("literal-secret-value");
    const snap = JSON.parse(body) as { a2a: { agents: { name: string; url: string; tokenRef: string; hasToken: boolean }[] } };
    expect(snap.a2a.agents[0]).toEqual({ name: "legacy", url: "https://legacy.example.com", tokenRef: "", hasToken: true });
  });

  test("PUT /api/settings/web prevents lockout and validates CIDRs/IPs", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    // Reject non-loopback listen when credentials would be cleared
    const lockoutRes = await fetch(`${h.server.url}/api/settings/web`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        listen: "0.0.0.0:7300",
        trustedLan: ["192.168.1.0/24"],
        trustedProxies: [],
        hosts: [],
        clearCredentials: true,
      }),
    });
    expect(lockoutRes.status).toBe(400);

    // Reject invalid CIDR
    const badCidr = await fetch(`${h.server.url}/api/settings/web`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        listen: "127.0.0.1:7300",
        trustedLan: ["not-a-cidr"],
        trustedProxies: [],
        hosts: [],
      }),
    });
    expect(badCidr.status).toBe(400);

    // Accept non-loopback with valid credentials already present + valid trustedLan
    const okRes = await fetch(`${h.server.url}/api/settings/web`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        listen: "0.0.0.0:7300",
        trustedLan: ["192.168.1.0/24"],
        trustedProxies: ["127.0.0.1"],
        hosts: ["rho.local:7300"],
      }),
    });
    expect(okRes.status).toBe(200);
    const reloadedEnv: Record<string, string | undefined> = {};
    loadDotenv(h.envFile, reloadedEnv);
    const reloaded = parseConfig(readFileSync(h.configFile, "utf8"), reloadedEnv, h.configFile);
    expect(reloaded.web.listen).toBe("0.0.0.0:7300");
    expect(reloaded.web.trustedLan).toEqual(["192.168.1.0/24"]);
    expect(reloaded.web.hosts).toEqual(["rho.local:7300"]);

    // Reject clearing credentials on loopback when hosts or trusted_proxies remain non-empty.
    const clearWithHosts = await fetch(`${h.server.url}/api/settings/web`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        enabled: true,
        listen: "127.0.0.1:7300",
        trustedLan: [],
        trustedProxies: ["127.0.0.1"],
        hosts: ["rho.local:7300"],
        clearCredentials: true,
      }),
    });
    expect(clearWithHosts.status).toBe(400);

    // Changing credentials revokes every web_sessions row.
    const tok = h.sessions.create();
    expect(h.sessions.verify(tok)).toBe(true);
    const pwRes = await fetch(`${h.server.url}/api/settings/web`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ password: "new-secret-password" }),
    });
    expect(pwRes.status).toBe(200);
    expect(h.sessions.verify(tok)).toBe(false);
  });

  test("OAuth start/poll/answer flow drives loginProvider and restart invokes callback", async () => {
    const h = setupHarness({ oauthPrompt: true });
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    const startRes = await fetch(`${h.server.url}/api/settings/oauth/start`, {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "anthropic" }),
    });
    expect(startRes.status).toBe(200);
    const { id } = (await startRes.json()) as { id: string };

    // Wait briefly for loginProvider prompt (since only oauth has login(), it jumps straight to manual_code)
    let state: {
      status: string;
      events: { text: string }[];
      pendingPrompt?: { promptId: string; kind: string; options?: { value: string }[] };
    } = { status: "running", events: [] };
    for (let i = 0; i < 30; i++) {
      state = (await (await fetch(`${h.server.url}/api/settings/oauth/${id}`)).json()) as typeof state;
      if (state.pendingPrompt?.kind === "text") break;
      await Bun.sleep(10);
    }
    expect(state.events.some((e) => e.text.includes("https://auth.example.com/anthropic"))).toBe(true);
    expect(state.pendingPrompt?.kind).toBe("text");

    await fetch(`${h.server.url}/api/settings/oauth/${id}/answer`, {
      method: "POST",
      headers,
      body: JSON.stringify({ promptId: state.pendingPrompt!.promptId, value: "good-code" }),
    });

    for (let i = 0; i < 30; i++) {
      state = (await (await fetch(`${h.server.url}/api/settings/oauth/${id}`)).json()) as typeof state;
      if (state.status === "done" || state.status === "error") break;
      await Bun.sleep(10);
    }
    expect(state.status).toBe("done");

    const restartRes = await fetch(`${h.server.url}/api/system/restart`, { method: "POST", headers });
    expect(restartRes.status).toBe(200);
    for (let i = 0; i < 20 && h.getRestarted() === 0; i++) await Bun.sleep(10);
    expect(h.getRestarted()).toBe(1);

    // While serve drains for the restart, the snapshot says so and another click queues no second restart.
    const snap = (await (await fetch(`${h.server.url}/api/settings`)).json()) as { restarting: boolean; bootId: string };
    expect(snap.restarting).toBe(true);
    expect(snap.bootId).toBeTruthy();
    expect((await fetch(`${h.server.url}/api/system/restart`, { method: "POST", headers })).status).toBe(200);
    await Bun.sleep(60);
    expect(h.getRestarted()).toBe(1);
  });

  test("v6 Part 1: general.experimental.approvalDecision validates roles.approval and persists to config.toml", async () => {
    const h = setupHarness();
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    // Initially false
    const snap0 = (await (await fetch(`${h.server.url}/api/settings`)).json()) as {
      general: { experimental: { approvalDecision: boolean } };
    };
    expect(snap0.general.experimental).toEqual({ approvalDecision: false });

    // Enabling without roles.approval set fails validation
    const badEnable = await fetch(`${h.server.url}/api/settings/general`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ experimental: { approvalDecision: true } }),
    });
    expect(badEnable.status).toBe(400);

    // Set roles.approval directly, then enable experimental.approvalDecision
    const setRole = await fetch(`${h.server.url}/api/settings/roles`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        roles: {
          default: "anthropic/claude-sonnet-4-5",
          approval: "openrouter/typesafe/jev-1.14",
        },
      }),
    });
    expect(setRole.status).toBe(200);

    const goodEnable = await fetch(`${h.server.url}/api/settings/general`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ experimental: { approvalDecision: true } }),
    });
    expect(goodEnable.status).toBe(200);
    const snap1 = (await goodEnable.json()) as { general: { experimental: { approvalDecision: boolean } } };
    expect(snap1.general.experimental.approvalDecision).toBe(true);

    // While enabled, changing another role to @approval is rejected
    const badRef = await fetch(`${h.server.url}/api/settings/roles`, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        roles: {
          default: "anthropic/claude-sonnet-4-5",
          approval: "openrouter/typesafe/jev-1.14",
          smol: "@approval",
        },
      }),
    });
    expect(badRef.status).toBe(400);

    // /api/models/decisions answers cleanly
    const decRes = await fetch(`${h.server.url}/api/models/decisions`);
    expect(decRes.status).toBe(200);
    expect(await decRes.json()).toEqual({ providers: [] });
  });

  test("OAuthCoordinator settles aborted prompts on eviction and returns 400 for malformed params", async () => {
    const h = setupHarness({ oauthPrompt: true });
    const headers = { Origin: h.server.url, "Content-Type": "application/json" };

    expect((await fetch(`${h.server.url}/api/settings/oauth/%ZZ`)).status).toBe(400);
    expect((await fetch(`${h.server.url}/api/settings/oauth/%ZZ/answer`, { method: "POST", headers, body: JSON.stringify({ promptId: "p1", value: "x" }) })).status).toBe(400);

    // Start 21 OAuth sessions so the first one is evicted and its pending prompt settles via abort
    const ids: string[] = [];
    for (let i = 0; i < 21; i++) {
      const r = await fetch(`${h.server.url}/api/settings/oauth/start`, {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "anthropic" }),
      });
      expect(r.status).toBe(200);
      ids.push(((await r.json()) as { id: string }).id);
    }
    expect((await fetch(`${h.server.url}/api/settings/oauth/${ids[0]}`)).status).toBe(404);
    expect((await fetch(`${h.server.url}/api/settings/oauth/${ids[20]}`)).status).toBe(200);
  });
  describe("providers: key source and removal", () => {
    const snap = async (h: ReturnType<typeof setupHarness>) =>
      (await (await fetch(`${h.server.url}/api/settings`)).json()) as SettingsSnapshot;
    const remove = (h: ReturnType<typeof setupHarness>, id: string) =>
      fetch(`${h.server.url}/api/settings/providers/remove`, {
        method: "POST",
        headers: { Origin: h.server.url, "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
    const builtin = (s: SettingsSnapshot, id: string) => s.providers.builtins.find((b) => b.id === id)!;
    const appendConfig = (h: ReturnType<typeof setupHarness>, lines: string[]) =>
      writeFileSync(h.configFile, `${readFileSync(h.configFile, "utf8")}\n${lines.join("\n")}\n`);

    test("the snapshot says where a provider's key comes from", async () => {
      const h = setupHarness();
      h.env.OPENAI_API_KEY = "x";
      const s = await snap(h);
      expect(builtin(s, "anthropic")).toMatchObject({ keySource: "file", credentialStored: true });
      expect(builtin(s, "openai")).toMatchObject({ keySource: "environment", credentialStored: false });
    });

    test("a provider whose auth entry names no variable gets pi-ai's", async () => {
      const h = setupHarness();
      writeFileSync(h.envFile, `${readFileSync(h.envFile, "utf8")}GROQ_API_KEY=gsk-1\n`);
      expect(builtin(await snap(h), "groq")).toMatchObject({ apiKeyEnv: "GROQ_API_KEY", keySource: "file", configured: true });
    });

    test("removing a built-in clears its stored key, OAuth login and override", async () => {
      const h = setupHarness();
      appendConfig(h, ["[providers.anthropic]", 'base_url = "https://proxy.example"']);
      const res = await remove(h, "anthropic");
      expect(res.status).toBe(200);
      const envText = readFileSync(h.envFile, "utf8");
      expect(envText).not.toContain("ANTHROPIC_API_KEY");
      expect(envText).toContain("BRAVE_API_KEY=brave-secret-123");
      expect(parseConfig(readFileSync(h.configFile, "utf8"), {}, h.configFile).providers.anthropic).toBeUndefined();
      expect(h.runtime.loggedOut).toEqual(["anthropic"]);
      const s = (await res.json()) as SettingsSnapshot;
      expect(s.restartRequired).toBe(true);
      expect(builtin(s, "anthropic")).toMatchObject({ configured: false, keySource: null, credentialStored: false });
    });

    test("a key pi read at start but that is gone now does not count as configured", async () => {
      const h = setupHarness({ staleEnv: ["openai"] });
      expect(builtin(await snap(h), "openai")).toMatchObject({ configured: false, keySource: null });
      h.env.OPENAI_API_KEY = "x";
      expect(builtin(await snap(h), "openai")).toMatchObject({ configured: true, keySource: "environment" });
    });

    test("ambient environment credentials still count as configured", async () => {
      const h = setupHarness({ staleEnv: ["amazon-bedrock"] });
      expect(builtin(await snap(h), "amazon-bedrock")).toMatchObject({ configured: true });
    });

    test("removing clears an API key pi stored itself", async () => {
      const h = setupHarness({ storedKey: ["groq"] });
      expect(builtin(await snap(h), "groq")).toMatchObject({ configured: true, credentialStored: true });
      const res = await remove(h, "groq");
      expect(res.status).toBe(200);
      expect(h.runtime.loggedOut).toEqual(["groq"]);
      expect(builtin((await res.json()) as SettingsSnapshot, "groq")).toMatchObject({ configured: false, credentialStored: false });
    });

    test("removing keeps custom models and roles", async () => {
      const h = setupHarness();
      appendConfig(h, ['[models."anthropic/x"]', "context_window = 1000"]);
      expect((await remove(h, "anthropic")).status).toBe(200);
      const cfg = parseConfig(readFileSync(h.configFile, "utf8"), {}, h.configFile);
      expect(cfg.models["anthropic/x"]).toBeDefined();
      expect(readFileSync(h.configFile, "utf8")).toContain('default = "anthropic/claude-sonnet-4-5"');
    });

    test("a key from the process environment is not removed", async () => {
      const h = setupHarness();
      h.env.OPENAI_API_KEY = "x";
      const res = await remove(h, "openai");
      expect(res.status).toBe(200);
      expect(h.env.OPENAI_API_KEY).toBe("x");
      expect(builtin((await res.json()) as SettingsSnapshot, "openai")).toMatchObject({ configured: true, keySource: "environment" });
    });

    test("remove refuses unknown and custom ids", async () => {
      const h = setupHarness();
      appendConfig(h, ["[providers.myllm]", 'base_url = "https://llm.example/v1"', 'api = "openai-completions"']);
      expect((await remove(h, "nope")).status).toBe(400);
      expect((await remove(h, "myllm")).status).toBe(400);
    });
  });

  describe("live config classification and hooks", () => {
    function liveHarness(failKeys: Set<string> = new Set()) {
      const calls: { next: RhoConfig; live: { key: string; how: LiveHow }[]; env: Record<string, string | undefined> }[] = [];
      const h = setupHarness({
        onConfigChanged: async (next, live, env) => {
          calls.push({ next, live, env });
          return {
            failed: live
              .filter((l) => failKeys.has(l.key))
              .map((l) => ({ key: l.key, error: "simulated hook failure" })),
          };
        },
      });
      const headers = { Origin: h.server.url, "Content-Type": "application/json" };
      const putGeneral = (body: Record<string, unknown>) =>
        fetch(`${h.server.url}/api/settings/general`, { method: "PUT", headers, body: JSON.stringify(body) });
      const putProviders = (body: Record<string, unknown>) =>
        fetch(`${h.server.url}/api/settings/providers`, { method: "PUT", headers, body: JSON.stringify(body) });
      return { h, calls, putGeneral, putProviders };
    }

    test("a save that changes nothing needs no restart", async () => {
      const { calls, putGeneral } = liveHarness();
      const res = await putGeneral({ timezone: "UTC", runs: { maxTurns: 200 } });
      expect(res.status).toBe(200);
      const snap = (await res.json()) as SettingsSnapshot;
      expect(snap.restartRequired).toBe(false);
      expect(snap.pendingRestart).toEqual([]);
      expect(snap.appliedLive).toEqual([]);
      expect(calls).toHaveLength(0);
    });

    test("live keys apply and only restart-only keys are pending", async () => {
      const { calls, putGeneral } = liveHarness();
      const res = await putGeneral({ timezone: "Asia/Shanghai", runs: { maxTurns: 50 } });
      expect(res.status).toBe(200);
      const snap = (await res.json()) as SettingsSnapshot;
      expect(calls).toHaveLength(1);
      expect(calls[0]!.live).toEqual([{ key: "runs.max_turns", how: "shared" }]);
      expect(snap.appliedLive).toEqual(["runs.max_turns"]);
      expect(snap.pendingRestart).toEqual(["general.timezone"]);
      expect(snap.restartRequired).toBe(true);
    });

    test("pending restart keys accumulate across saves", async () => {
      const { putGeneral } = liveHarness();
      await putGeneral({ timezone: "Asia/Shanghai" });
      const res = await putGeneral({ runs: { maxTurns: 42 } });
      expect(res.status).toBe(200);
      const snap = (await res.json()) as SettingsSnapshot;
      expect(snap.appliedLive).toEqual(["runs.max_turns"]);
      expect(snap.pendingRestart).toEqual(["general.timezone"]);
      expect(snap.restartRequired).toBe(true);
    });

    test("a hook failure moves the key to pending", async () => {
      const { putGeneral } = liveHarness(new Set(["log.level"]));
      const res = await putGeneral({ log: { level: "debug" }, runs: { maxTurns: 42 } });
      expect(res.status).toBe(200);
      const snap = (await res.json()) as SettingsSnapshot;
      expect(snap.appliedLive).toEqual(["runs.max_turns"]);
      expect(snap.pendingRestart).toEqual(["log.level"]);
      expect(snap.restartRequired).toBe(true);
    });

    test("without a hook every change needs a restart", async () => {
      const h = setupHarness();
      const res = await fetch(`${h.server.url}/api/settings/general`, {
        method: "PUT",
        headers: { Origin: h.server.url, "Content-Type": "application/json" },
        body: JSON.stringify({ runs: { maxTurns: 42 } }),
      });
      expect(res.status).toBe(200);
      const snap = (await res.json()) as SettingsSnapshot;
      expect(snap.appliedLive).toEqual([]);
      expect(snap.pendingRestart).toEqual(["runs.max_turns"]);
      expect(snap.restartRequired).toBe(true);
    });

    test("a provider key saved in the env file is live", async () => {
      const { calls, putProviders } = liveHarness();
      const res = await putProviders({ secrets: { OPENAI_API_KEY: "x" } });
      expect(res.status).toBe(200);
      const snap = (await res.json()) as SettingsSnapshot;
      expect(calls).toHaveLength(1);
      expect(calls[0]!.live).toEqual([{ key: "env.OPENAI_API_KEY", how: "providerKey" }]);
      expect(snap.appliedLive).toEqual(["env.OPENAI_API_KEY"]);
      expect(snap.pendingRestart).toEqual([]);
      expect(snap.restartRequired).toBe(false);
    });
  });
});
