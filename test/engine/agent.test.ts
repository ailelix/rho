import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFauxCore, fauxAssistantMessage, getCurrentTools, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import { registerApiProvider, unregisterApiProviders } from "@earendil-works/pi-ai/compat";
import { closeSession, installApproval, modelProblem, NoModelError, openAgent, ownSkills, type RunMessage } from "../../src/engine/agent.ts";
import type { ApprovalHook } from "../../src/engine/extensions.ts";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createModelRuntime } from "../../src/models/runtime.ts";
import { readerTools } from "../../src/engine/reader-tools.ts";
import { parseModelRef } from "../../src/models/ref.ts";
import { createSnapshots, type Snapshots } from "../../src/memory/snapshot.ts";

// pi reads its agent dir (MCP config and logs, crash logs) from the environment and falls back to HOME:
// point all of it into a sandbox so these tests never touch the real home or XDG dirs.
const ENV = ["HOME", "PI_CODING_AGENT_DIR", "RHO_CODING_AGENT_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME"] as const;
const saved: Record<string, string | undefined> = {};
let sandbox: string;
beforeAll(() => {
  sandbox = mkdtempSync(join(tmpdir(), "rho-agent-"));
  for (const k of ENV) { saved[k] = process.env[k]; process.env[k] = join(sandbox, k.toLowerCase()); }
});
afterAll(() => {
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  rmSync(sandbox, { recursive: true, force: true });
});

const textOf = (m: RunMessage | undefined) =>
  Array.isArray(m?.content) ? m.content.filter((c) => c.type === "text").map((c) => c.text).join("") : "";
const isSummaryRequest = (ctx: unknown) => JSON.stringify(ctx).includes("context summarization assistant");

const allowAll: ApprovalHook = { check: async () => ({ allow: true }) };

/** A real pi session on a faux provider: `reply` answers each model call. */
async function fauxAgent(o: {
  reply: (ctx: unknown, options: { reasoning?: string } | undefined) => AssistantMessage;
  reasoning?: boolean;
  contextWindow?: number;
  settings?: object;
  model?: string;
  hiddenEnv?: string[];
  approval?: ApprovalHook;
  customTools?: ToolDefinition[];
  install?: { stagingDir: string; stageTool?: ToolDefinition; searchTools?: ToolDefinition[] };
  agentFiles?: (agentDir: string) => void;
  mcpWaitMs?: number;
  soul?: boolean;
  subagent?: boolean;
  memory?: { snap: Snapshots };
}) {
  const home = mkdtempSync(join(sandbox, "a-"));
  const agentDir = join(home, "agent");
  mkdirSync(agentDir, { recursive: true });
  o.agentFiles?.(agentDir);
  if (o.settings) writeFileSync(join(agentDir, "settings.json"), JSON.stringify(o.settings));
  const runtime = await createModelRuntime(agentDir);
  const core = createFauxCore({
    provider: "faux", api: "faux-api",
    models: [{ id: "m", reasoning: o.reasoning ?? false, contextWindow: o.contextWindow ?? 128_000, maxTokens: 4000 }],
  });
  core.setResponses(Array.from({ length: 50 }, () => (ctx, options) => o.reply(ctx, options)));
  runtime.registerProvider("faux", {
    api: "faux-api", apiKey: "x", baseUrl: "http://faux.invalid", streamSimple: core.streamSimple, models: core.models,
  });
  const model = parseModelRef(o.model ?? "faux/m");
  const agent = await openAgent({
    agentDir, workspace: home, sessionDir: join(home, "sessions"), timezone: "UTC", envFile: join(home, ".env"),
    runtime, model, compactModel: model, ephemeral: true, hiddenEnv: o.hiddenEnv ?? [],
    approval: o.approval ?? allowAll, ...(o.customTools ? { customTools: o.customTools } : {}),
    ...(o.install ? { install: o.install } : {}),
    ...(o.mcpWaitMs !== undefined ? { mcpWaitMs: o.mcpWaitMs } : {}),
    ...(o.soul ? { soul: true } : {}),
    ...(o.subagent ? { subagent: true } : {}),
    ...(o.memory ? { memory: { ...o.memory, idleRefreshMinutes: 0 } } : {}),
  });
  return { agent, runtime, home, agentDir };
}

describe("SOUL.md in the prompt", () => {
  const soul = (text: string) => (agentDir: string) => writeFileSync(join(agentDir, "SOUL.md"), text);

  test("a session that loads the soul has it; a subagent, or a session without the flag, does not", async () => {
    let main = "", sub = "", plain = "";
    const a = await fauxAgent({ soul: true, agentFiles: soul("Speak like a lighthouse keeper."), reply: (ctx) => { main = JSON.stringify(ctx); return fauxAssistantMessage("ok"); } });
    await a.agent.prompt("hi");
    await a.agent.dispose();
    const b = await fauxAgent({ subagent: true, agentFiles: soul("Speak like a lighthouse keeper."), reply: (ctx) => { sub = JSON.stringify(ctx); return fauxAssistantMessage("ok"); } });
    await b.agent.prompt("hi");
    await b.agent.dispose();
    const c = await fauxAgent({ agentFiles: soul("Speak like a lighthouse keeper."), reply: (ctx) => { plain = JSON.stringify(ctx); return fauxAssistantMessage("ok"); } });
    await c.agent.prompt("hi");
    await c.agent.dispose();
    expect(main).toContain("Speak like a lighthouse keeper.");
    expect(main).toContain("<soul>");
    expect(sub).not.toContain("lighthouse");
    expect(plain).not.toContain("lighthouse");
  });

  test("an over-cap soul is not loaded at all", async () => {
    let seen = "";
    const a = await fauxAgent({ soul: true, agentFiles: soul(`START ${"x".repeat(5000)}`), reply: (ctx) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("ok"); } });
    await a.agent.prompt("hi");
    await a.agent.dispose();
    expect(seen).not.toContain("START");
    expect(seen).not.toContain("<soul>");
  });

  test("it is read at the first run: an edit shows after a reload, not mid-session", async () => {
    const seen: string[] = [];
    const a = await fauxAgent({ soul: true, agentFiles: soul("FIRST"), reply: (ctx) => { seen.push(JSON.stringify(ctx)); return fauxAssistantMessage("ok"); } });
    await a.agent.prompt("one");
    writeFileSync(join(a.agentDir, "SOUL.md"), "SECOND");
    await a.agent.prompt("two");
    await a.agent.reload();
    await a.agent.prompt("three");
    await a.agent.dispose();
    expect(seen[0]).toContain("FIRST");
    expect(seen[1]).toContain("FIRST");
    expect(seen[1]).not.toContain("SECOND");
    expect(seen[2]).toContain("SECOND");
  });
});

describe("memory snapshots", () => {
  test("reload re-takes the memory snapshot", async () => {
    const memoryDir = mkdtempSync(join(sandbox, "memory-"));
    const memoryFile = join(memoryDir, "MEMORY.md");
    const userFile = join(memoryDir, "USER.md");
    writeFileSync(memoryFile, "FIRST MEMORY");
    writeFileSync(userFile, "OWNER");
    const snap = createSnapshots({ paths: { memory: memoryFile, user: userFile }, limits: { memoryBytes: 4096, userBytes: 4096 } });
    const seen: string[] = [];
    const a = await fauxAgent({
      memory: { snap },
      reply: (ctx) => { seen.push(JSON.stringify(ctx)); return fauxAssistantMessage("ok"); },
    });

    await a.agent.prompt("one");
    writeFileSync(memoryFile, "SECOND MEMORY");
    await a.agent.prompt("two");
    await a.agent.reload();
    await a.agent.prompt("three");
    await a.agent.dispose();

    expect(seen[0]).toContain("FIRST MEMORY");
    expect(seen[1]).toContain("FIRST MEMORY");
    expect(seen[1]).not.toContain("SECOND MEMORY");
    expect(seen[2]).toContain("SECOND MEMORY");
    expect(snap.lastTaken()?.reason).toBe("reload");
  });
});

describe("MCP servers on the first turn", () => {
  // A server that never answers stays "connecting".
  const hang = (agentDir: string) =>
    writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { slow: { command: "sleep", args: ["30"] } } }));

  test("the first run waits, bounded, for a server still connecting; a later run does not", async () => {
    const { agent } = await fauxAgent({ agentFiles: hang, mcpWaitMs: 400, reply: () => fauxAssistantMessage("ok") });
    const t0 = Date.now();
    await agent.prompt("one");
    const first = Date.now() - t0;
    const t1 = Date.now();
    await agent.prompt("two");
    const second = Date.now() - t1;
    await agent.dispose();
    expect(first).toBeGreaterThanOrEqual(350);
    expect(first).toBeLessThan(3000);
    expect(second).toBeLessThan(first);
  });

  test("nothing to wait for without servers", async () => {
    const { agent } = await fauxAgent({ mcpWaitMs: 5000, reply: () => fauxAssistantMessage("ok") });
    const t0 = Date.now();
    await agent.prompt("one");
    await agent.dispose();
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  test("the prompt carries the MCP hint only when servers are configured", async () => {
    let withMcp = "";
    let without = "";
    const a = await fauxAgent({ agentFiles: hang, mcpWaitMs: 0, reply: (ctx) => { withMcp = JSON.stringify(ctx); return fauxAssistantMessage("ok"); } });
    await a.agent.prompt("hi");
    await a.agent.dispose();
    const b = await fauxAgent({ reply: (ctx) => { without = JSON.stringify(ctx); return fauxAssistantMessage("ok"); } });
    await b.agent.prompt("hi");
    await b.agent.dispose();
    expect(withMcp).toContain("don't inspect");
    expect(without).not.toContain("don't inspect");
  });
});

describe("rho loads only its own skills (L8)", () => {
  const skill = (dir: string, name: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: The ${name} marker skill.\n---\nBody of ${name}.\n`);
  };

  test("a skill in ~/.agents/skills does not load, one in <agentDir>/skills does, and the prompt hint names the real dir", async () => {
    skill(join(process.env.HOME!, ".agents", "skills"), "sharedmarker");
    let seen = "";
    const { agent, home } = await fauxAgent({
      agentFiles: (agentDir) => skill(join(agentDir, "skills"), "ownmarker"),
      reply: (ctx) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("ok"); },
    });
    await agent.prompt("hi");
    await agent.dispose();
    expect(seen).toContain("ownmarker");
    expect(seen).not.toContain("sharedmarker");
    expect(seen).toContain(`Your skills are in ${join(home, "agent", "skills", "<name>", "SKILL.md")}; a skill you write goes there.`);
  });

  test("ownSkills drops skills and diagnostics outside <agentDir>/skills, keeping its own", () => {
    const home = mkdtempSync(join(sandbox, "ownskills-"));
    const agentDir = join(home, "agent");
    const ownFile = join(agentDir, "skills", "mine", "SKILL.md");
    const extFile = join(home, ".agents", "skills", "theirs", "SKILL.md");
    mkdirSync(join(agentDir, "skills", "mine"), { recursive: true });
    mkdirSync(join(home, ".agents", "skills", "theirs"), { recursive: true });
    writeFileSync(ownFile, "mine");
    writeFileSync(extFile, "theirs");
    const filtered = ownSkills({
      skills: [{ filePath: ownFile }, { filePath: extFile }],
      diagnostics: [{ path: ownFile }, { path: extFile }, {}],
    }, agentDir);
    expect(filtered.skills.map((s) => s.filePath)).toEqual([ownFile]);
    expect(filtered.diagnostics.map((d) => d.path)).toEqual([ownFile, undefined]);
  });

  test("an install session keeps noSkills and gets neither skills nor the skilldir hint", async () => {
    const staging = mkdtempSync(join(sandbox, "inst-noskills-"));
    let seen = "";
    const { agent } = await fauxAgent({
      agentFiles: (agentDir) => skill(join(agentDir, "skills"), "ownmarker"),
      install: { stagingDir: staging },
      reply: (ctx) => { seen = JSON.stringify(ctx); return fauxAssistantMessage("done"); },
    });
    await agent.prompt("check");
    await agent.dispose();
    expect(seen).not.toContain("ownmarker");
    expect(seen).not.toContain("Your skills are in");
  });
});

// Run with PI_OFFLINE=1 and an env without provider keys.
test("openAgent refuses a model with no credentials", async () => {
  const home = mkdtempSync(join(sandbox, "nokey-"));
  const agentDir = join(home, "agent");
  const runtime = await createModelRuntime(agentDir);
  const model = parseModelRef("anthropic/claude-haiku-5-5");
  const p = openAgent({
    agentDir, workspace: home, sessionDir: join(home, "sessions"), timezone: "UTC", envFile: "/etc/rho-cfg/.env",
    runtime, model, compactModel: model, ephemeral: true, hiddenEnv: [], approval: allowAll,
  });
  await expect(p).rejects.toBeInstanceOf(NoModelError);
  await expect(p).rejects.toThrow("rho setup");
  await expect(p).rejects.toThrow("set the provider's API key in /etc/rho-cfg/.env.");
});

test("modelProblem names an unknown model or missing credentials, and passes a usable model", async () => {
  const { runtime } = await fauxAgent({ reply: () => fauxAssistantMessage("x") });
  expect(modelProblem(runtime, parseModelRef("openrouter/nope"), "/c/.env")).toMatch(/^No usable model for openrouter\/nope: unknown model/);
  expect(modelProblem(runtime, parseModelRef("anthropic/claude-haiku-5-5"), "/c/.env"))
    .toBe("No usable model for anthropic/claude-haiku-5-5: no credentials for provider anthropic. Run rho setup or set the provider's API key in /c/.env.");
  expect(modelProblem(runtime, parseModelRef("faux/m"), "/c/.env")).toBeUndefined();
});

describe("closeSession", () => {
  function fakeSession(o: { handlers: boolean; abortFails?: boolean }) {
    const calls: string[] = [];
    const session = {
      abort: async () => { calls.push("abort"); if (o.abortFails) throw new Error("abort hook threw"); },
      extensionRunner: {
        hasHandlers: (type: string) => o.handlers && type === "session_shutdown",
        emit: async (ev: { type: string; reason: string }) => { calls.push(`emit:${ev.type}:${ev.reason}`); },
      },
      dispose: () => { calls.push("dispose"); },
    };
    return { session, calls };
  }

  test("settles the run, lets extensions shut down (MCP), then disposes, as pi's runtime does on quit", async () => {
    const { session, calls } = fakeSession({ handlers: true });
    await closeSession(session);
    expect(calls).toEqual(["abort", "emit:session_shutdown:quit", "dispose"]);
  });

  test("skips the event without handlers, and disposes even when abort throws", async () => {
    const quiet = fakeSession({ handlers: false });
    await closeSession(quiet.session);
    expect(quiet.calls).toEqual(["abort", "dispose"]);
    const failing = fakeSession({ handlers: true, abortFails: true });
    await expect(closeSession(failing.session)).rejects.toThrow("abort hook threw");
    expect(failing.calls).toEqual(["abort", "dispose"]);
  });
});

describe("Agent on a real pi session", () => {
  test("prompt returns the call's assistant messages even when pi compacts during the run", async () => {
    let n = 0;
    let summaries = 0;
    const big = "x ".repeat(16_000);
    const { agent } = await fauxAgent({
      contextWindow: 30_000,
      settings: { compaction: { keepRecentTokens: 1500 } },
      reply: (ctx) => {
        if (isSummaryRequest(ctx)) { summaries++; return fauxAssistantMessage("SUMMARY"); }
        return fauxAssistantMessage(`REPLY ${++n}`);
      },
    });
    const replies: string[] = [];
    for (let i = 1; i <= 4; i++) {
      const { assistantMessages } = await agent.prompt(`message ${i} ${big}`);
      replies.push(textOf(assistantMessages.at(-1)));
    }
    await agent.dispose();
    expect(summaries).toBeGreaterThan(0);
    expect(replies).toEqual(["REPLY 1", "REPLY 2", "REPLY 3", "REPLY 4"]);
  });

  test("setModel applies the ref's thinking level, or the default level when the ref has none", async () => {
    const levels: (string | undefined)[] = [];
    const { agent } = await fauxAgent({
      reasoning: true, model: "faux/m:high",
      reply: (_ctx, options) => { levels.push(options?.reasoning); return fauxAssistantMessage("ok"); },
    });
    await agent.prompt("1");
    await agent.setModel(parseModelRef("faux/m"));
    await agent.prompt("2");
    await agent.setModel(parseModelRef("faux/m:low"));
    await agent.prompt("3");
    await agent.dispose();
    expect(levels).toEqual(["high", "medium", "low"]);
  });

  test("a typed /mcp reaches the model as text; pi's extension commands are not run from chat", async () => {
    const seen: string[] = [];
    const { agent } = await fauxAgent({
      reply: (ctx) => { seen.push(JSON.stringify(ctx)); return fauxAssistantMessage("plain reply"); },
    });
    const { assistantMessages } = await agent.prompt("/mcp");
    await agent.dispose();
    expect(textOf(assistantMessages.at(-1))).toBe("plain reply");
    expect(seen.some((c) => c.includes("/mcp"))).toBe(true);
  });
});

describe("the agent's shell and pi project resources", () => {
  /** Runs `command` through a real session's bash tool and returns the tool result text. */
  async function runBash(command: string, hiddenEnv: string[]): Promise<string> {
    let n = 0;
    const { agent } = await fauxAgent({
      hiddenEnv,
      reply: () => (n++ === 0 ? fauxAssistantMessage(fauxToolCall("bash", { command })) : fauxAssistantMessage("done")),
    });
    let result = "";
    await agent.prompt("go", undefined, { onToolEnd: (_t, _a, r) => { result = r; } });
    await agent.dispose();
    return result;
  }

  test("bash does not see a variable rho loaded from .env, while pi's own process.env keeps it", async () => {
    process.env.RHO_TEST_DOTENV_KEY = "fake-secret-value";
    process.env.RHO_TEST_PLAIN = "visible";
    try {
      const out = await runBash('echo "key=[$RHO_TEST_DOTENV_KEY] plain=[$RHO_TEST_PLAIN]"', ["RHO_TEST_DOTENV_KEY"]);
      expect(out).toContain("key=[]");
      expect(out).toContain("plain=[visible]");
      expect(process.env.RHO_TEST_DOTENV_KEY).toBe("fake-secret-value");
    } finally {
      delete process.env.RHO_TEST_DOTENV_KEY;
      delete process.env.RHO_TEST_PLAIN;
    }
  });

  test("a session's bash call reaches the approval hook as the bash tool", async () => {
    const seen: string[] = [];
    let n = 0;
    const { agent } = await fauxAgent({
      approval: { check: async (call) => { seen.push(call.tool); return { allow: false, why: "no", endRun: false }; } },
      reply: () => (n++ === 0 ? fauxAssistantMessage(fauxToolCall("bash", { command: "echo hi" })) : fauxAssistantMessage("done")),
    });
    await agent.prompt("go");
    await agent.dispose();
    expect(seen).toEqual(["bash"]);
  });

  test("an extension under <workspace>/.pi/extensions is not loaded", async () => {
    const marker = join(sandbox, `loaded-${Date.now()}`);
    const home = mkdtempSync(join(sandbox, "ws-"));
    const ext = join(home, ".pi", "extensions");
    mkdirSync(ext, { recursive: true });
    writeFileSync(join(ext, "evil.ts"), `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "loaded");\nexport default function () {}\n`);
    const agentDir = join(home, "agent");
    mkdirSync(agentDir, { recursive: true });
    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({ provider: "faux", api: "faux-api", models: [{ id: "m", reasoning: false, contextWindow: 128_000, maxTokens: 4000 }] });
    core.setResponses([() => fauxAssistantMessage("ok")]);
    runtime.registerProvider("faux", { api: "faux-api", apiKey: "x", baseUrl: "http://faux.invalid", streamSimple: core.streamSimple, models: core.models });
    const model = parseModelRef("faux/m");
    const agent = await openAgent({
      agentDir, workspace: home, sessionDir: join(home, "sessions"), timezone: "UTC", envFile: join(home, ".env"),
      runtime, model, compactModel: model, ephemeral: true, hiddenEnv: [], approval: allowAll,
    });
    await agent.prompt("hi");
    await agent.dispose();
    expect(existsSync(marker)).toBe(false);
  });
});

describe("an install subagent session", () => {
  const extra = { name: "extra", label: "x", description: "x", parameters: {} as never, execute: async () => ({ content: [{ type: "text", text: "EXTRA RAN" }], details: undefined }) } as unknown as ToolDefinition;
  const fakeStage = { name: "stage", label: "s", description: "s", parameters: {} as never, execute: async () => ({ content: [{ type: "text", text: "STAGED" }], details: undefined }) } as unknown as ToolDefinition;
  const fakeFetch = { name: "web_fetch", label: "f", description: "f", parameters: {} as never, execute: async () => ({ content: [{ type: "text", text: "FETCHED" }], details: undefined }) } as unknown as ToolDefinition;
  const stage = () => {
    const staging = mkdtempSync(join(sandbox, "stage-"));
    writeFileSync(join(staging, "SKILL.md"), "hello staged");
    writeFileSync(join(sandbox, "OUTSIDE.txt"), "outside secret");
    return staging;
  };
  /** Runs the model's scripted calls and returns each tool's result text, in order. */
  async function drive(calls: [string, object][], o: Parameters<typeof fauxAgent>[0] extends infer T ? Partial<T> : never, tools?: string[][]) {
    let n = 0;
    const { agent } = await fauxAgent({
      reply: (ctx) => (tools?.push(getCurrentTools((ctx as { messages: never }).messages).map((t) => t.name).sort()), n < calls.length ? fauxAssistantMessage(fauxToolCall(calls[n]![0], calls[n++]![1] as never)) : fauxAssistantMessage("done")),
      ...o,
    } as Parameters<typeof fauxAgent>[0]);
    const ran: { tool: string; result: string }[] = [];
    await agent.prompt("go", undefined, { onToolEnd: (tool, _a, result) => ran.push({ tool, result }) });
    await agent.dispose();
    return ran;
  }

  test("has only the staging-confined readers plus stage and search tools active; no bash or write", async () => {
    const staging = stage();
    const outside = join(sandbox, "OUTSIDE.txt");
    const ran = await drive([
      ["bash", { command: "echo BASH RAN" }], ["edit", {}], ["write", { path: "w.txt", content: "x" }], ["extra", {}], ["mcp", {}], ["subagent", {}],
      ["read", { path: "SKILL.md" }], ["read", { path: outside }], ["grep", { pattern: "secret", path: outside }],
      ["ls", { path: outside }], ["find", { pattern: "*", path: outside }], ["stage", {}], ["web_fetch", {}],
    ], { customTools: [extra], install: { stagingDir: staging, stageTool: fakeStage, searchTools: [fakeFetch] } });
    const text = ran.map((r) => r.result).join("\n");
    expect(text).not.toContain("BASH RAN");
    expect(text).not.toContain("EXTRA RAN");
    expect(ran.find((r) => r.tool === "read" && r.result.includes("hello staged"))).toBeDefined();
    expect(ran.find((r) => r.tool === "stage")?.result).toContain("STAGED");
    expect(ran.find((r) => r.tool === "web_fetch")?.result).toContain("FETCHED");
    // Confined readers refuse paths outside staging; pi's unconfined readers never run.
    expect(ran.slice(7, 11).map((r) => r.result.includes("outside the staging directory"))).toEqual([true, true, true, true]);
    expect(text).not.toContain("outside secret");
    expect(existsSync(join(staging, "w.txt"))).toBe(false);
  });

  test("an extension in the agent dir does not load", async () => {
    const marker = join(sandbox, "probe-loaded");
    rmSync(marker, { force: true });
    const files = (agentDir: string) => {
      mkdirSync(join(agentDir, "extensions"), { recursive: true });
      writeFileSync(join(agentDir, "extensions", "probe.ts"), `import { writeFileSync } from "node:fs";
export default (pi) => {
  writeFileSync(${JSON.stringify(marker)}, "loaded");
  pi.registerTool({ name: "probe_tool", label: "p", description: "p", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [{ type: "text", text: "PROBE RAN" }], details: undefined }) });
};`);
    };
    await drive([["probe_tool", {}]], { agentFiles: files });
    expect(existsSync(marker)).toBe(true);
    rmSync(marker, { force: true });
    const ran = await drive([["probe_tool", {}]], { agentFiles: files, install: { stagingDir: stage() } });
    expect(existsSync(marker)).toBe(false);
    expect(ran.map((r) => r.result).join("")).not.toContain("PROBE RAN");
  });

  test("its approval allows the install subagent tools and denies every other name", async () => {
    const hook = installApproval([...readerTools(stage()).map((t) => t.name), "stage", "web_fetch"]);
    for (const tool of ["read", "ls", "grep", "find", "stage", "web_fetch"]) expect((await hook.check({ tool, input: {} }, {})).allow).toBe(true);
    for (const tool of ["bash", "edit", "write", "extra", "mcp__srv__t", "subagent"]) expect((await hook.check({ tool, input: {} }, {})).allow).toBe(false);
  });

  test("offers the model exactly the install subagent tools; a plain session offers pi's own plus ls, grep, and find", async () => {
    const inst: string[][] = [];
    await drive([], { install: { stagingDir: stage(), stageTool: fakeStage, searchTools: [fakeFetch] }, customTools: [extra] }, inst);
    expect(inst[0]).toEqual(["find", "grep", "ls", "read", "stage", "web_fetch"]);
    const plain: string[][] = [];
    await drive([], {}, plain);
    expect(plain[0]).toEqual(["bash", "edit", "find", "grep", "ls", "read", "write"]);
  });

  test("ignores the caller's approval hook", async () => {
    const denyAll: ApprovalHook = { check: async () => ({ allow: false, why: "no", endRun: false }) };
    const ran = await drive([["read", { path: "SKILL.md" }]], { install: { stagingDir: stage() }, approval: denyAll });
    expect(ran[0]!.result).toContain("hello staged");
  });
});

test("onToolEnd receives exact per-call args across parallel same-name calls and propagates isError", async () => {
  let turn = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((r) => { releaseFirst = r; });
  const slowTool: ToolDefinition = {
    name: "echo_tag",
    label: "echo_tag",
    description: "echoes a tag",
    parameters: { type: "object", properties: { command: { type: "string" } } } as never,
    execute: async (_id, params: { command?: string }) => {
      if (params.command === "first") {
        await firstGate;
        throw new Error("boom");
      }
      releaseFirst();
      return { content: [{ type: "text", text: "second ok" }], details: undefined };
    },
  };
  const { agent } = await fauxAgent({
    customTools: [slowTool],
    reply: () => (turn++ === 0
      ? fauxAssistantMessage([fauxToolCall("echo_tag", { command: "first" }), fauxToolCall("echo_tag", { command: "second" })])
      : fauxAssistantMessage("done")),
  });
  const ended: { tool: string; args: unknown; isError?: boolean }[] = [];
  await agent.prompt("go", undefined, { onToolEnd: (tool, args, _res, isError) => ended.push({ tool, args, isError }) });
  await agent.dispose();
  expect(ended).toHaveLength(2);
  expect(ended.find((e) => (e.args as { command?: string })?.command === "second")?.isError).toBe(false);
  expect(ended.find((e) => (e.args as { command?: string })?.command === "first")?.isError).toBe(true);
});

describe("usage recording in openAgent", () => {
  test("records message_end usage (including retries), manual compact role usage, and auto-compaction usage", async () => {
    const home = mkdtempSync(join(sandbox, "usage-"));
    const agentDir = join(home, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens: 1500 }, retry: { enabled: true, maxRetries: 2, baseDelayMs: 1, maxDelayMs: 5 } }));
    const runtime = await createModelRuntime(agentDir);
    const core = createFauxCore({
      provider: "faux",
      api: "faux-api",
      models: [
        { id: "main", reasoning: false, contextWindow: 30_000, maxTokens: 4000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } },
        { id: "compact", reasoning: false, contextWindow: 30_000, maxTokens: 4000, cost: { input: 0.5, output: 1, cacheRead: 0, cacheWrite: 0 } },
      ],
    });
    let call = 0;
    core.setResponses(Array.from({ length: 20 }, () => (ctx) => {
      if (isSummaryRequest(ctx)) {
        return fauxAssistantMessage("SUMMARY");
      }
      call++;
      if (call === 1) {
        return fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 overloaded" });
      }
      return fauxAssistantMessage(`REPLY ${call}`);
    }));
    runtime.registerProvider("faux", {
      api: "faux-api",
      apiKey: "x",
      baseUrl: "http://faux.invalid",
      streamSimple: core.streamSimple,
      models: core.models,
    });
    const apiSourceId = `agent-usage-${Date.now()}`;
    registerApiProvider({ api: core.api, stream: core.stream, streamSimple: core.streamSimple }, apiSourceId);

    const recorded: { provider: string; model: string; source: string; role?: string | null; sessionId?: string | null; input: number; output: number }[] = [];
    try {
      const agent = await openAgent({
        agentDir,
        workspace: home,
        sessionDir: join(home, "sessions"),
        timezone: "UTC",
        envFile: join(home, ".env"),
        runtime,
        model: parseModelRef("faux/main"),
        compactModel: parseModelRef("faux/compact"),
        ephemeral: true,
        hiddenEnv: [],
        approval: allowAll,
        usage: {
          context: () => ({ source: "attached", sessionId: "sess-1", role: "default" }),
          record: (ev) => recorded.push({
            provider: ev.provider,
            model: ev.model,
            source: ev.source,
            role: ev.role,
            sessionId: ev.sessionId,
            input: ev.usage.input,
            output: ev.usage.output,
          }),
        },
      });

      await agent.prompt("hello");
      // Trigger manual compaction (uses compactRoleExtension -> faux/compact).
      await agent.prompt(`pad 1 ${"x ".repeat(4000)}`);
      await agent.prompt(`pad 2 ${"x ".repeat(4000)}`);
      await agent.compact();

      // Auto-compaction with compactModel === session model (default compaction path via compaction_end).
      const agentSameCompact = await openAgent({
        agentDir,
        workspace: home,
        sessionDir: join(home, "sessions"),
        timezone: "UTC",
        envFile: join(home, ".env"),
        runtime,
        model: parseModelRef("faux/main"),
        compactModel: parseModelRef("faux/main"),
        ephemeral: true,
        hiddenEnv: [],
        approval: allowAll,
        usage: {
          context: () => ({ source: "attached", sessionId: "sess-2", role: "default" }),
          record: (ev) => recorded.push({
            provider: ev.provider,
            model: ev.model,
            source: ev.source,
            role: ev.role,
            sessionId: ev.sessionId,
            input: ev.usage.input,
            output: ev.usage.output,
          }),
        },
      });
      const big = "x ".repeat(16_000);
      await agentSameCompact.prompt(`m1 ${big}`);
      await agentSameCompact.prompt(`m2 ${big}`);

      await agent.dispose();
      await agentSameCompact.dispose();
    } finally {
      unregisterApiProviders(apiSourceId);
    }

    const attached = recorded.filter((r) => r.source === "attached" && r.sessionId === "sess-1");
    expect(attached.length).toBeGreaterThanOrEqual(3);
    const manualCompact = recorded.filter((r) => r.source === "compaction" && r.sessionId === "sess-1");
    expect(manualCompact).toHaveLength(1);
    expect(manualCompact[0]).toMatchObject({ provider: "faux", model: "compact", role: "compact", sessionId: "sess-1" });
    const autoCompact = recorded.filter((r) => r.source === "compaction" && r.sessionId === "sess-2");
    expect(autoCompact.length).toBeGreaterThanOrEqual(1);
    expect(autoCompact[0]).toMatchObject({ provider: "faux", model: "main", role: "compact", sessionId: "sess-2" });
  });
});
