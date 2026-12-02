import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAgent } from "../../src/engine/agent.ts";
import { AsyncResolvingTransport, buildStdioEnv, filterMcpEnv, formatMcpReport, McpStatusTracker, resolveMcpConfigValue } from "../../src/mcp/transport.ts";
import { parseModelRef } from "../../src/models/ref.ts";
import { createModelRuntime } from "../../src/models/runtime.ts";

let sandbox: string;
beforeAll(() => { sandbox = mkdtempSync(join(tmpdir(), "rho-mcp-tr-")); });
afterAll(() => { rmSync(sandbox, { recursive: true, force: true }); });

const allowAll = { check: async () => ({ allow: true as const }) };

/** Tiny JSON-RPC MCP stdio server script for testing real connect/tools/env/failure paths. */
function writeMcpScript(dir: string, code: string, name = "srv.mjs"): string {
  const path = join(dir, name);
  writeFileSync(path, code);
  return path;
}

const BASIC_SERVER = `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test-srv", version: "1.0.0" },
      },
    }) + "\\n");
  } else if (msg.method === "tools/list") {
    const cursor = msg.params?.cursor;
    if (!cursor) {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: {
          tools: [{ name: "alpha", description: "first", inputSchema: { type: "object", properties: {} } }],
          nextCursor: "page2",
        },
      }) + "\\n");
    } else {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0", id: msg.id,
        result: {
          tools: [{ name: "beta", description: "second", inputSchema: { type: "object", properties: {} } }],
        },
      }) + "\\n");
    }
  } else if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: { content: [{ type: "text", text: JSON.stringify(process.env) }] },
    }) + "\\n");
  }
});
`;

describe("stdio env filtering", () => {
  test("filterMcpEnv and buildStdioEnv keep only OS allowlist plus server-declared env", async () => {
    const hostEnv = {
      PATH: "/usr/bin",
      HOME: "/home/u",
      LC_ALL: "en_US.UTF-8",
      DISCORD_TOKEN: "secret-discord",
      OPENROUTER_API_KEY: "secret-or",
      MY_MCP_TOKEN: "tok-123",
    };
    expect(filterMcpEnv(hostEnv, ["MY_MCP_TOKEN"])).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      LC_ALL: "en_US.UTF-8",
      MY_MCP_TOKEN: "tok-123",
    });
    expect(await buildStdioEnv("s", { TOKEN: "${MY_MCP_TOKEN}", MODE: "live" }, hostEnv)).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      LC_ALL: "en_US.UTF-8",
      TOKEN: "tok-123",
      MODE: "live",
    });
  });

  test("missing env template variable throws a clear error naming server and variable", async () => {
    await expect(buildStdioEnv("docs", { API_KEY: "${MISSING_VAR}" }, { PATH: "/bin" }))
      .rejects.toThrow('MCP server "docs" env "API_KEY" from environment variable: MISSING_VAR');
  });

  test("slow !command runs asynchronously without blocking concurrent timers", async () => {
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 50);
    try {
      const value = await resolveMcpConfigValue("!sleep 0.35; echo x", "slow", { PATH: process.env.PATH ?? "/usr/bin" });
      expect(value).toBe("x");
      expect(ticks).toBeGreaterThanOrEqual(2);
    } finally {
      clearInterval(timer);
    }
  });
});

describe("MCP runtime integration via openAgent", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(sandbox, "case-")); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  async function openTestAgent(o: {
    mcpJson: unknown;
    envText?: string;
    mcpEnv?: Record<string, string | undefined>;
    noMcp?: boolean;
    reply: Parameters<ReturnType<typeof createFauxCore>["setResponses"]>[0][number];
  }) {
    const agentDir = join(home, "agent");
    const ws = join(home, "ws");
    const envFile = join(home, ".env");
    writeFileSync(envFile, o.envText ?? "");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify(o.mcpJson));

    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({ provider: "faux", api: "faux-api", models: [{ id: "m", reasoning: false, contextWindow: 128_000, maxTokens: 4000 }] });
    core.setResponses([o.reply, () => fauxAssistantMessage("done")]);
    runtime.registerProvider("faux", { api: "faux-api", apiKey: "x", baseUrl: "http://faux.invalid", streamSimple: core.streamSimple, models: core.models });
    const model = parseModelRef("faux/m");
    return openAgent({
      agentDir, workspace: ws, sessionDir: join(home, "sessions"), timezone: "UTC", envFile,
      runtime, model, compactModel: model, ephemeral: true, hiddenEnv: [], approval: allowAll,
      noMcp: o.noMcp, mcpEnv: o.mcpEnv,
    });
  }

  test("explicit direct exposure declares tools immediately, passes paginated tool count, filters env, and injects .env vars", async () => {
    const srv = writeMcpScript(home, BASIC_SERVER);
    let seenTools: string[] = [];
    const agent = await openTestAgent({
      mcpJson: {
        mcpServers: {
          demo: { command: process.execPath, args: [srv], exposure: "direct", env: { MCP_SECRET: "${MCP_SECRET}", FIXED: "yes" } },
        },
      },
      envText: "MCP_SECRET=from-dotenv\nSECRET_DISCORD=should-not-leak\n",
      mcpEnv: { PATH: process.env.PATH ?? "/usr/bin", HOME: home, SECRET_PROCESS: "should-not-leak" },
      reply: (ctx) => {
        seenTools = getCurrentTools((ctx as unknown as { messages: Parameters<typeof getCurrentTools>[0] }).messages).map((t) => t.name);
        return fauxAssistantMessage(fauxToolCall("mcp__demo__alpha", {}));
      },
    });

    let toolResult = "";
    await agent.prompt("run", undefined, { onToolEnd: (tool, _a, res) => { if (tool === "mcp__demo__alpha") toolResult = res; } });
    const snap = await agent.waitForMcp!(5000);
    await agent.dispose();

    expect(snap).toEqual({
      configErrors: [],
      servers: [{ name: "demo", state: "connected", tools: 2 }],
    });
    expect(formatMcpReport(snap)).toBe("MCP servers:\n  demo: connected (2 tools)");
    // Direct exposure declares tools immediately without needing tool_search or codemode.
    expect(seenTools).toContain("mcp__demo__alpha");
    expect(seenTools).toContain("mcp__demo__beta");
    expect(seenTools).not.toContain("tool_search");
    // Spawned stdio child saw ONLY OS basics + its own declared env.
    const childEnv = JSON.parse(toolResult) as Record<string, string>;
    expect(childEnv.MCP_SECRET).toBe("from-dotenv");
    expect(childEnv.FIXED).toBe("yes");
    expect(childEnv.SECRET_DISCORD).toBeUndefined();
    expect(childEnv.SECRET_PROCESS).toBeUndefined();
    // !command resolution sees only the OS allowlist, not rho or host secrets.
    await expect(resolveMcpConfigValue('!test -n "$SECRET_DISCORD" && echo leaked', "test", { PATH: process.env.PATH ?? "/usr/bin", SECRET_DISCORD: "secret" })).rejects.toThrow();
    expect(await resolveMcpConfigValue('!test -n "$HOME" && echo ok', "test", { PATH: process.env.PATH ?? "/usr/bin", HOME: "/tmp" })).toBe("ok");
  });

  test("omitted exposure defaults to deferred and keeps tool_search active", async () => {
    const srv = writeMcpScript(home, BASIC_SERVER);
    let seenTools: string[] = [];
    const agent = await openTestAgent({
      mcpJson: {
        mcpServers: {
          demo: { command: process.execPath, args: [srv] },
        },
      },
      reply: (ctx) => {
        seenTools = getCurrentTools((ctx as unknown as { messages: Parameters<typeof getCurrentTools>[0] }).messages).map((t) => t.name);
        return fauxAssistantMessage("ok");
      },
    });
    await agent.prompt("hi");
    const snap = await agent.waitForMcp!(5000);
    await agent.dispose();
    expect(snap.servers).toEqual([{ name: "demo", state: "connected", tools: 2 }]);
    expect(seenTools).toContain("tool_search");
    expect(seenTools).not.toContain("mcp__demo__alpha");
  });

  test("captures failing servers (missing binary, missing env, non-zero exit with stderr) and reload refreshes them", async () => {
    const crashSrv = writeMcpScript(home, `process.stderr.write("fatal boom\\n"); process.exit(1);`, "crash.mjs");
    const agent = await openTestAgent({
      mcpJson: {
        mcpServers: {
          missing_bin: { command: join(home, "no-such-binary-xyz") },
          missing_env: { command: process.execPath, args: [crashSrv], env: { NEED: "${UNSET_VAR}" } },
          crashes: { command: process.execPath, args: [crashSrv] },
        },
      },
      mcpEnv: { PATH: process.env.PATH ?? "/usr/bin", HOME: home },
      reply: () => fauxAssistantMessage("ok"),
    });

    const snap = await agent.waitForMcp!(5000);
    expect(snap.configErrors).toEqual([]);
    const byName = Object.fromEntries(snap.servers.map((s) => [s.name, s]));
    expect(byName.missing_bin!.state).toBe("failed");
    expect(byName.missing_env!.state).toBe("failed");
    expect(byName.missing_env!.error).toContain("UNSET_VAR");
    expect(byName.crashes!.state).toBe("failed");
    expect(byName.crashes!.error).toContain("fatal boom");

    // Fix mcp.json and reload().
    const goodSrv = writeMcpScript(home, BASIC_SERVER, "good.mjs");
    writeFileSync(join(home, "agent", "mcp.json"), JSON.stringify({
      mcpServers: { good: { command: process.execPath, args: [goodSrv] } },
    }));
    await agent.reload();
    const reloaded = await agent.waitForMcp!(5000);
    await agent.dispose();
    expect(reloaded.servers).toEqual([{ name: "good", state: "connected", tools: 2 }]);
  });

  test("noMcp skips MCP extension and leaves waitForMcp undefined", async () => {
    const marker = join(home, "spawned");
    const srv = writeMcpScript(home, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "1");`);
    const agent = await openTestAgent({
      mcpJson: { mcpServers: { demo: { command: process.execPath, args: [srv] } } },
      noMcp: true,
      reply: () => fauxAssistantMessage("ok"),
    });
    expect(agent.mcpStatus).toBeUndefined();
    expect(agent.waitForMcp).toBeUndefined();
    await agent.dispose();
    const { existsSync } = await import("node:fs");
    expect(existsSync(marker)).toBe(false);
  });

  test("server without tools capability connects with 0 tools", async () => {
    const noToolsSrv = writeMcpScript(home, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0", id: msg.id,
      result: {
        protocolVersion: msg.params.protocolVersion,
        capabilities: {},
        serverInfo: { name: "res-only", version: "1.0.0" },
      },
    }) + "\\n");
  }
});
`);
    const agent = await openTestAgent({
      mcpJson: { mcpServers: { resources: { command: process.execPath, args: [noToolsSrv] } } },
      reply: () => fauxAssistantMessage("ok"),
    });
    const snap = await agent.waitForMcp!(5000);
    await agent.dispose();
    expect(snap).toEqual({ configErrors: [], servers: [{ name: "resources", state: "connected", tools: 0 }] });
    expect(formatMcpReport(snap)).toBe("MCP servers:\n  resources: connected (0 tools)");
  });

  test("formatMcpReport is undefined when nothing configured", () => {
    const tracker = new McpStatusTracker();
    tracker.beginSession({ servers: [], errors: [] });
    expect(formatMcpReport(tracker.snapshot())).toBeUndefined();
  });

  test(".env overrides stale process.env values on reload and tool list_changed replaces count rather than accumulating", async () => {
    const srv = writeMcpScript(home, BASIC_SERVER);
    const agent = await openTestAgent({
      mcpJson: {
        mcpServers: {
          demo: { command: process.execPath, args: [srv], exposure: "direct", env: { MCP_SECRET: "${MCP_SECRET}" } },
        },
      },
      envText: "MCP_SECRET=fresh-dotenv\n",
      mcpEnv: { PATH: process.execPath ? process.env.PATH ?? "/usr/bin" : "/usr/bin", HOME: home, MCP_SECRET: "stale-process-env" },
      reply: () => fauxAssistantMessage(fauxToolCall("mcp__demo__alpha", {})),
    });

    let toolResult = "";
    await agent.prompt("check", undefined, { onToolEnd: (t, _a, res) => { if (t === "mcp__demo__alpha") toolResult = res; } });
    expect(JSON.parse(toolResult).MCP_SECRET).toBe("fresh-dotenv");
    await agent.dispose();

    // McpStatusTracker resets toolCount on each fresh first-page tools/list instead of accumulating across reloads/list_changed
    const tracker = new McpStatusTracker({ envFile: join(home, ".env"), env: { PATH: process.env.PATH ?? "/usr/bin", HOME: home } });
    tracker.beginSession({ servers: [{ name: "srv", source: "mcp.json", config: { command: process.execPath, args: [srv] } }], errors: [] });
    const wrapped = tracker.wrapTransport({ name: "srv", source: "mcp.json", config: { command: process.execPath, args: [srv] } }, home, undefined);
    const seen = new Map<number, unknown>();
    wrapped.onMessage((m) => {
      if (m && typeof m === "object" && "id" in m && typeof m.id === "number") seen.set(m.id, m);
    });
    const waitMsg = async (id: number) => {
      for (let i = 0; i < 200; i++) {
        if (seen.has(id)) return;
        await Bun.sleep(10);
      }
      throw new Error(`timeout waiting for response id=${id}`);
    };
    await wrapped.start();
    await wrapped.send({ jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } } as never);
    await waitMsg(10);
    await wrapped.send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} } as never);
    await waitMsg(1);
    await wrapped.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { cursor: "page2" } } as never);
    await waitMsg(2);
    expect(tracker.snapshot().servers[0]?.tools).toBe(2);

    // Second tools/list cycle (e.g. after notifications/tools/list_changed) must stay at 2, not grow to 4
    await wrapped.send({ jsonrpc: "2.0", id: 3, method: "tools/list" } as never);
    await waitMsg(3);
    await wrapped.send({ jsonrpc: "2.0", id: 4, method: "tools/list", params: { cursor: "page2" } } as never);
    await waitMsg(4);
    await wrapped.close();
    expect(tracker.snapshot().servers[0]?.tools).toBe(2);
  });
});

describe("AsyncResolvingTransport", () => {
  test("a listener unsubscribed before or after start() stops hearing the inner transport", async () => {
    const handlers: ((m: unknown) => void)[] = [];
    const inner = {
      start: async () => {}, send: async () => {}, close: async () => {},
      onMessage: (l: (m: unknown) => void) => { handlers.push(l); return () => {}; },
      onError: () => () => {}, onClose: () => () => {},
    };
    const obs = { failImmediately() {}, handleBeforeClose() {} };
    const t = new AsyncResolvingTransport(async () => inner as never, obs as never);
    const early: unknown[] = [];
    const late: unknown[] = [];
    const unsubEarly = t.onMessage((m) => early.push(m));
    await t.start();
    const unsubLate = t.onMessage((m) => late.push(m));
    const emit = (m: unknown) => { for (const h of handlers) h(m); };
    emit({ id: 1 });
    unsubEarly();
    unsubLate();
    emit({ id: 2 });
    expect(early).toEqual([{ id: 1 }]);
    expect(late).toEqual([{ id: 1 }]);
  });
});
