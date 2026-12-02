import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { openAgent } from "../../src/engine/agent.ts";
import { btwSnapshotFromSession, type ContextSessionLike } from "../../src/engine/context.ts";
import type { ApprovalHook } from "../../src/engine/extensions.ts";
import { createModelRuntime } from "../../src/models/runtime.ts";
import { webFetchTool } from "../../src/search/fetch.ts";
import { webSearchTool } from "../../src/search/search.ts";

describe("btwSnapshotFromSession", () => {
  test("snapshots system prompt, clones non-system messages, closes dangling tool calls, and captures current model", () => {
    const originalUser = { role: "user", content: "find the port", timestamp: 2 };
    const session: ContextSessionLike = {
      getContextUsage: () => ({ tokens: 1000, contextWindow: 100_000, percent: 1 }),
      model: { provider: "anthropic", id: "claude-sonnet-4-5", contextWindow: 200_000 },
      thinkingLevel: "high",
      systemPrompt: "base fallback",
      messages: [
        { role: "system", content: "", sections: { preamble: "BASE", soul: "<soul>\nDirect\n</soul>" }, timestamp: 1 },
        originalUser,
        {
          role: "assistant",
          content: [
            { type: "text", text: "Checking now" },
            { type: "toolCall", id: "tc-1", name: "bash", arguments: { command: "ls" } },
          ],
          timestamp: 3,
        },
      ],
      state: { tools: [] },
      getAllTools: () => [],
    };

    const snap = btwSnapshotFromSession(session, { provider: "fallback", model: "m" });
    expect(snap.model).toEqual({ provider: "anthropic", model: "claude-sonnet-4-5", level: "high" });
    expect(snap.systemPrompt).toContain("BASE");
    expect(snap.systemPrompt).toContain("<soul>\nDirect\n</soul>");
    expect(snap.messages.map((m) => (m as { role: string }).role)).toEqual(["user", "assistant", "toolResult"]);
    expect((snap.messages[2] as { toolCallId: string; isError: boolean }).toolCallId).toBe("tc-1");
    expect((snap.messages[2] as { isError: boolean }).isError).toBe(true);

    // Mutating the snapshot must never affect the parent session's objects.
    (snap.messages[0] as { content: string }).content = "mutated";
    expect(originalUser.content).toBe("find the port");
  });
});

describe("openAgent btw integration", () => {
  const ENV = ["HOME", "PI_CODING_AGENT_DIR", "RHO_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
  const saved: Record<string, string | undefined> = {};
  let sandbox: string;

  beforeAll(() => {
    sandbox = mkdtempSync(join(tmpdir(), "rho-btw-"));
    for (const k of ENV) { saved[k] = process.env[k]; process.env[k] = join(sandbox, k.toLowerCase()); }
  });

  afterAll(() => {
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    rmSync(sandbox, { recursive: true, force: true });
  });

  test("seeds throwaway in-memory session with parent context, read-only tools only, approval hook, btw usage, and untouched parent file", async () => {
    const home = mkdtempSync(join(sandbox, "h-"));
    const agentDir = join(home, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "SOUL.md"), "Concise lighthouse tone.");
    writeFileSync(join(home, "notes.txt"), "PORT=4321\n");

    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({
      provider: "faux-btw",
      api: "faux-btw-api",
      models: [{ id: "m", reasoning: false, contextWindow: 100_000, maxTokens: 4000 }],
    });

    const seenContexts: unknown[] = [];
    let btwCalls = 0;
    core.setResponses([
      () => fauxAssistantMessage("Parent answer"),
      (ctx) => {
        seenContexts.push(ctx);
        btwCalls++;
        return fauxAssistantMessage(fauxToolCall("read", { path: join(home, "notes.txt") }));
      },
      (ctx) => {
        seenContexts.push(ctx);
        btwCalls++;
        return fauxAssistantMessage("Port is 4321.");
      },
      (ctx) => {
        seenContexts.push(ctx);
        btwCalls++;
        return fauxAssistantMessage(fauxToolCall("read", { path: join(home, "notes.txt") }));
      },
      (ctx) => {
        seenContexts.push(ctx);
        btwCalls++;
        return fauxAssistantMessage("Read was blocked by approval.");
      },
    ]);

    const apiSourceId = `btw-test-${Date.now()}`;
    registerApiProvider({ api: core.api, stream: core.stream, streamSimple: core.streamSimple }, apiSourceId);
    runtime.registerProvider("faux-btw", {
      api: core.api,
      apiKey: "test",
      baseUrl: "http://faux.invalid",
      streamSimple: core.streamSimple,
      models: core.models,
    });

    const recorded: { source: string; sessionId?: string | null }[] = [];
    const checkedTools: string[] = [];
    let allowReads = true;
    const approval: ApprovalHook = {
      check: async (call) => {
        checkedTools.push(call.tool);
        return allowReads ? { allow: true } : { allow: false, why: "denied by test", endRun: false };
      },
    };

    const parent = await openAgent({
      agentDir,
      envFile: join(home, ".env"),
      workspace: home,
      sessionDir: join(home, "sessions"),
      timezone: "UTC",
      runtime,
      model: { provider: "faux-btw", model: "m" },
      compactModel: { provider: "faux-btw", model: "m" },
      approval,
      hiddenEnv: [],
      soul: true,
      noMcp: true,
      usage: {
        context: { source: "attached", sessionId: "parent-1", role: "default" },
        record: (ev) => recorded.push({ source: ev.source, sessionId: ev.sessionId }),
      },
    });

    try {
      await parent.prompt("Remember my server setup.");
      const parentFileBefore = readFileSync(parent.sessionFile!, "utf8");
      const snap = parent.btwSnapshot();

      const searchTools = [
        webSearchTool({ provider: "duckduckgo" }),
        webFetchTool(),
      ];
      const btwAgent = await openAgent({
        agentDir,
        envFile: join(home, ".env"),
        workspace: home,
        sessionDir: join(home, "sessions"),
        timezone: "UTC",
        runtime,
        model: snap.model,
        compactModel: snap.model,
        ephemeral: true,
        noMcp: true,
        btw: { systemPrompt: snap.systemPrompt, messages: snap.messages, searchTools },
        approval,
        hiddenEnv: [],
        usage: {
          context: { source: "btw", sessionId: "parent-1", role: "default" },
          record: (ev) => recorded.push({ source: ev.source, sessionId: ev.sessionId }),
        },
      });

      expect(btwAgent.sessionFile).toBeUndefined();
      const res1 = await btwAgent.prompt("What port is in notes.txt?");
      expect(btwCalls).toBe(2);
      expect(checkedTools).toEqual(["read"]);
      expect(JSON.stringify(res1.assistantMessages.at(-1)?.content)).toContain("4321");

      const firstBtwCtx = seenContexts[0] as { messages: Array<{ role: string; content?: unknown }> };
      const declaredToolNames = getCurrentTools(firstBtwCtx.messages as never).map((t) => t.name).sort();
      expect(declaredToolNames).toEqual(["find", "grep", "ls", "read", "web_fetch", "web_search"]);
      expect(JSON.stringify(firstBtwCtx)).toContain("Concise lighthouse tone.");
      expect(JSON.stringify(firstBtwCtx)).toContain("Remember my server setup.");
      expect(JSON.stringify(firstBtwCtx)).toContain("Parent answer");

      allowReads = false;
      const res2 = await btwAgent.prompt("Read notes.txt again.");
      expect(checkedTools).toEqual(["read", "read"]);
      expect(JSON.stringify(res2.assistantMessages.at(-1)?.content)).toContain("blocked by approval");

      await btwAgent.dispose();

      // Parent session file and usage source attribution remain exact.
      expect(readFileSync(parent.sessionFile!, "utf8")).toBe(parentFileBefore);
      expect(recorded).toEqual([
        { source: "attached", sessionId: "parent-1" },
        { source: "btw", sessionId: "parent-1" },
        { source: "btw", sessionId: "parent-1" },
        { source: "btw", sessionId: "parent-1" },
        { source: "btw", sessionId: "parent-1" },
      ]);
    } finally {
      await parent.dispose();
      unregisterApiProviders(apiSourceId);
    }
  });
});
