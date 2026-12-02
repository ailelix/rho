import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { openAgent } from "../../src/engine/agent.ts";
import {
  computeContextBreakdown,
  formatContextReport,
  snapshotFromSession,
  type ContextSessionLike,
  type ContextSnapshot,
} from "../../src/engine/context.ts";
import type { ApprovalHook } from "../../src/engine/extensions.ts";
import { createSnapshots } from "../../src/memory/snapshot.ts";
import { createModelRuntime } from "../../src/models/runtime.ts";

const pad = (tokens: number) => "x".repeat(tokens * 4);

describe("computeContextBreakdown & formatContextReport", () => {
  test("formats full spec breakdown with real total, ~ estimates, MCP servers, deferred tools, and compact_at", () => {
    const snap: ContextSnapshot = {
      tokens: 142_000,
      contextWindow: 262_000,
      systemSections: {
        preamble: pad(3_000),
        skills: pad(800),
        cwd: pad(400),
        soul: pad(1_100),
        memory: pad(2_300),
        plan: pad(400),
        clock: pad(300),
        skilldir: pad(300),
        mcphint: pad(200),
        subagents: pad(300),
      },
      activeTools: [
        { name: "bash", description: "run", parameters: { type: "object", properties: { command: { type: "string", description: pad(6_480) } } } },
        { name: "mcp__gws__list", description: "list", parameters: { type: "object", properties: { q: { type: "string", description: pad(9_780) } } }, namespace: { name: "mcp__gws", aliases: ["gws"] } },
        { name: "mcp__github__get", description: "get", parameters: { type: "object", properties: { id: { type: "string", description: pad(1_680) } } }, namespace: { name: "mcp__github", aliases: ["github"] } },
      ],
      deferredTools: 41,
      messages: [
        { role: "user", content: pad(3_000) },
        { role: "assistant", content: [{ type: "text", text: pad(22_000) }] },
        { role: "toolResult", content: [{ type: "text", text: pad(86_000) }] },
        { role: "compactionSummary", summary: pad(4_000), tokensBefore: 100_000, timestamp: 1 },
      ],
    };

    const report = formatContextReport(computeContextBreakdown(snap, 0.7));
    const lines = report.split("\n");
    expect(lines).toHaveLength(5);
    expect(lines[0]).toBe("Context: 142k / 262k (54%) · compacts at 70% (183.4k)");
    expect(lines[1]).toBe(" System prompt  ~9.1k  (base 4.2k · soul 1.1k · memory 2.3k · plan 400 · other 1.1k)");
    expect(lines[2]).toMatch(/^ Tools          ~18(?:\.\d)?k\s+\(built-in 6\.5k · mcp: gws 9\.8k, github 1\.7k · deferred: 41 tools\)$/);
    expect(lines[3]).toBe(" Messages       ~115k  (you 3k · rho 22k · tool results 86k · summary 4k)");
    expect(lines[4]).toBe(" Free           120k");
  });

  test("post-compaction unknown total shows estimate with ~ and updates-after-next-reply notice", () => {
    const snap: ContextSnapshot = {
      tokens: null,
      contextWindow: 200_000,
      systemSections: { preamble: pad(4_000) },
      activeTools: [{ name: "read", description: pad(2_000), parameters: {} }],
      deferredTools: 1,
      messages: [
        { role: "compactionSummary", summary: pad(3_000), tokensBefore: 90_000, timestamp: 1 },
        { role: "user", content: pad(1_000) },
      ],
    };

    const report = formatContextReport(computeContextBreakdown(snap, 0.7));
    expect(report).toContain("Context: ~10k / 200k (5%) · updates after the next reply · compacts at 70% (140k)");
    expect(report).toContain("Tools          ~2k  (built-in 2k · deferred: 1 tool)");
    expect(report).toContain("Messages       ~4k  (you 1k · summary 3k)");
    expect(report).toContain("Free           ~190k");
  });

  test("omits compact clause when compact_at is 0 and handles unknown window and empty optional sections", () => {
    const snap: ContextSnapshot = {
      tokens: 1_500,
      contextWindow: null,
      systemSections: { preamble: pad(1_000), mcp_servers: pad(500) },
      activeTools: [],
      deferredTools: 0,
      messages: [],
    };

    const report = formatContextReport(computeContextBreakdown(snap, 0));
    expect(report).toBe([
      "Context: 1.5k / ?",
      " System prompt  ~1.5k  (base 1.5k)",
      " Tools          ~0     (built-in 0)",
      " Messages       ~0",
      " Free           unknown",
    ].join("\n"));
  });

  test("handles bashExecution, branchSummary, custom messages, and mcp__ fallback naming safely", () => {
    const snap: ContextSnapshot = {
      tokens: 10_000,
      contextWindow: 100_000,
      systemSections: { preamble: pad(1_000) },
      activeTools: [
        { name: "mcp__linear__search", description: pad(1_000), parameters: {} },
      ],
      deferredTools: 0,
      messages: [
        { role: "bashExecution", command: "ls", output: pad(500), excludeFromContext: false },
        { role: "bashExecution", command: "secret", output: pad(9_000), excludeFromContext: true },
        { role: "custom", content: pad(500) },
        { role: "branchSummary", summary: pad(1_000) },
        { role: "assistant", content: [{ type: "toolCall", name: "bash" }] },
      ],
    };

    const bd = computeContextBreakdown(snap, 0);
    expect(bd.tools.mcp).toEqual([{ server: "linear", tokens: bd.tools.mcp[0]!.tokens }]);
    expect(bd.tools.mcp[0]!.tokens).toBeGreaterThan(200);
    expect(bd.messages.you).toBe(Math.ceil(("ls".length + 2000) / 4) + 500);
    expect(bd.messages.summary).toBe(1000);
    expect(bd.messages.rho).toBeGreaterThan(0);
  });
});

describe("snapshotFromSession", () => {
  test("replays system sections from messages, separates active vs deferred tools, and falls back before first run", () => {
    const session: ContextSessionLike = {
      getContextUsage: () => ({ tokens: null, contextWindow: 128_000, percent: null }),
      model: { contextWindow: 128_000 },
      systemPrompt: "fallback",
      messages: [
        { role: "system", content: "", sections: { preamble: pad(200), soul: pad(100), plan: pad(50) }, timestamp: 1 },
        { role: "user", content: "hi", timestamp: 2 },
        { role: "system", content: "", sections: { plan: null, memory: pad(150), clock: pad(40) }, timestamp: 3 },
      ],
      state: {
        tools: [
          { name: "read", description: "read file", parameters: {} },
          { name: "mcp__gws__mail", description: "mail", parameters: {} },
          { name: "mcp__docs__search", description: "loaded deferred tool", parameters: {} },
        ],
      },
      getAllTools: () => [
        { name: "read", exposure: "direct" },
        { name: "mcp__gws__mail", exposure: "direct", namespace: { name: "mcp__gws", aliases: ["gws"] } },
        { name: "mcp__docs__search", exposure: "deferred", namespace: { name: "mcp__docs", aliases: ["docs"] } },
        { name: "mcp__docs__fetch", exposure: "deferred", namespace: { name: "mcp__docs", aliases: ["docs"] } },
        { name: "mcp__code__run", exposure: "codemode", namespace: { name: "mcp__code", aliases: ["code"] } },
        { name: "mcp__hidden__x", exposure: "hidden" },
      ],
    };

    const snap = snapshotFromSession(session);
    expect(snap.tokens).toBeNull();
    expect(snap.contextWindow).toBe(128_000);
    expect(Object.keys(snap.systemSections).sort()).toEqual(["clock", "memory", "preamble", "soul"]);
    expect(snap.activeTools.map((t) => t.name)).toEqual(["read", "mcp__gws__mail", "mcp__docs__search"]);
    expect(snap.activeTools[1]!.namespace?.aliases).toEqual(["gws"]);
    // mcp__docs__search was activated so it is NOT counted as deferred; hidden is excluded too.
    expect(snap.deferredTools).toBe(2);

    const noSystemSession: ContextSessionLike = {
      ...session,
      getContextUsage: () => undefined,
      model: undefined,
      messages: [],
    };
    const emptySnap = snapshotFromSession(noSystemSession, 64_000);
    expect(emptySnap.contextWindow).toBe(64_000);
    expect(emptySnap.systemSections).toEqual({ preamble: "fallback" });
  });
});

describe("openAgent contextSnapshot integration", () => {
  const ENV = ["HOME", "PI_CODING_AGENT_DIR", "RHO_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
  const saved: Record<string, string | undefined> = {};
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), "rho-ctx-"));
    for (const k of ENV) { saved[k] = process.env[k]; process.env[k] = join(sandbox, k.toLowerCase()); }
  });

  afterAll(() => {
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(sandbox, { recursive: true, force: true });
  });

  test("extracts real pi sections, tools, messages, and post-compaction state without mutating the session", async () => {
    const home = mkdtempSync(join(sandbox, "h-"));
    const agentDir = join(home, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 100 } }));
    writeFileSync(join(agentDir, "SOUL.md"), "Be helpful and direct.");
    const memFile = join(agentDir, "MEMORY.md");
    const userFile = join(agentDir, "USER.md");
    writeFileSync(memFile, "- Likes TypeScript");
    writeFileSync(userFile, "- Owner");

    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({
      provider: "faux-ctx",
      api: "faux-ctx-api",
      models: [{ id: "m", reasoning: false, contextWindow: 100_000, maxTokens: 4000 }],
    });
    core.setResponses([
      () => fauxAssistantMessage("First answer"),
      () => fauxAssistantMessage("Second answer"),
      () => fauxAssistantMessage("Summary of earlier turns."),
    ]);
    const apiSourceId = `ctx-test-${Date.now()}`;
    registerApiProvider({ api: core.api, stream: core.stream, streamSimple: core.streamSimple }, apiSourceId);
    runtime.registerProvider("faux-ctx", {
      api: core.api,
      apiKey: "test",
      baseUrl: "http://faux.invalid",
      streamSimple: core.streamSimple,
      models: core.models,
    });

    const allowAll: ApprovalHook = { check: async () => ({ allow: true }) };
    const snap = createSnapshots({ paths: { memory: memFile, user: userFile }, limits: { memoryBytes: 4096, userBytes: 4096 } });
    const agent = await openAgent({
      agentDir,
      envFile: join(home, ".env"),
      workspace: home,
      sessionDir: join(home, "sessions"),
      timezone: "UTC",
      runtime,
      model: { provider: "faux-ctx", model: "m" },
      compactModel: { provider: "faux-ctx", model: "m" },
      approval: allowAll,
      hiddenEnv: [],
      soul: true,
      memory: { snap, idleRefreshMinutes: 5 },
      plan: () => [{ text: "Check context", status: "in_progress" }],
      noMcp: true,
    });

    try {
      await agent.prompt(`Hello ${pad(150)}`);
      await agent.prompt(`More ${pad(150)}`);
      const bd = computeContextBreakdown(agent.contextSnapshot!(), 0.7);
      expect(bd.tokens).toBe(agent.contextTokens());
      expect(bd.tokens).toBeGreaterThan(0);
      expect(bd.contextWindow).toBe(100_000);
      expect(bd.systemPrompt.base).toBeGreaterThan(0);
      expect(bd.systemPrompt.soul).toBeGreaterThan(0);
      expect(bd.systemPrompt.memory).toBeGreaterThan(0);
      expect(bd.systemPrompt.plan).toBeGreaterThan(0);
      expect(bd.systemPrompt.other).toBeGreaterThan(0);
      expect(bd.tools.builtIn).toBeGreaterThan(0);
      expect(bd.messages.you).toBeGreaterThan(0);
      expect(bd.messages.rho).toBeGreaterThan(0);

      await agent.compact();
      const afterCompact = formatContextReport(computeContextBreakdown(agent.contextSnapshot!(), 0.7));
      expect(afterCompact).toContain("updates after the next reply");
      expect(afterCompact).toContain("summary");
    } finally {
      await agent.dispose();
      unregisterApiProviders(apiSourceId);
    }
  });
});
