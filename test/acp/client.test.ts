import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpAgent, type AcpAgentOptions } from "../../src/acp/client.ts";
import type { ToolCall } from "../../src/approval/call.ts";
import { RuleFile } from "../../src/approval/rules.ts";
import type { ApprovalDecider } from "../../src/approval/decider.ts";
import { Approvals } from "../../src/approval/service.ts";
import type { RhoConfig } from "../../src/config/load.ts";
import { GrantStore, openDb } from "../../src/store/db.ts";
import { sha256Bytes, UndoStore } from "../../src/undo/store.ts";

const fixture = join(import.meta.dir, "..", "fixtures", "acp-agent.ts");
const bun = process.execPath;

let dir: string;
let workspace: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-acp-"));
  workspace = join(dir, "ws");
  mkdirSync(workspace, { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(10);
  }
}

function agent(o: {
  scenario?: string;
  env?: Record<string, string>;
  check?: AcpAgentOptions["check"];
  completeUndo?: AcpAgentOptions["completeUndo"];
  progress?: (line: string) => void;
} = {}): AcpAgent {
  return new AcpAgent({
    name: "fake",
    config: {
      command: bun,
      args: [fixture],
      env: { ACP_SCENARIO: o.scenario ?? "echo", ...o.env },
    },
    workspace,
    hiddenEnv: () => [],
    approvalKey: "sub1",
    check: o.check ?? (async () => ({ allow: true })),
    ...(o.completeUndo ? { completeUndo: o.completeUndo } : {}),
    ...(o.progress ? { progress: o.progress } : {}),
  });
}

const textOf = (r: { assistantMessages: { content?: unknown }[] }) => {
  const content = r.assistantMessages[0]?.content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: string; text: string } => Boolean(p) && typeof p === "object" && "type" in p && p.type === "text" && "text" in p && typeof p.text === "string")
    .map((p) => p.text)
    .join("");
};

describe("ACP agent", () => {
  test("streams agent chunks and reports tool/plan progress", async () => {
    const lines: string[] = [];
    const a = agent({ progress: (l) => lines.push(l) });
    const result = await a.prompt("hi");
    expect(textOf(result)).toBe("hello world");
    expect(result.assistantMessages[0]?.stopReason).toBeUndefined();
    expect(lines.filter((l) => l.startsWith("📖 [ACP] Reading a file:"))).toHaveLength(1);
    expect(lines.some((l) => l.startsWith("📋 [ACP]"))).toBe(true);
    await a.dispose();
  });

  test("maps ACP tool kinds to rho's tool emojis and previews", async () => {
    const lines: string[] = [];
    const a = agent({ scenario: "tools", progress: (l) => lines.push(l) });
    await a.prompt("tools");
    expect(lines).toEqual([
      "📖 [ACP] Read: README.md",
      "✏️ [ACP] Edit: src/a.ts",
      "🔍 [ACP] Search: TODO",
      "💻 [ACP] Run: npm test",
      "🌐 [ACP] Fetch: https://example.com",
      "🔧 [ACP] Think: {}",
    ]);
    await a.dispose();
  });

  test("maps an allowed permission request to allow_once", async () => {
    const calls: ToolCall[] = [];
    const a = agent({
      scenario: "permission",
      check: async (call) => {
        calls.push(call);
        return { allow: true };
      },
    });
    const result = await a.prompt("run tests");
    expect(textOf(result)).toBe("permission:allow-once");
    expect(calls[0]).toEqual({ tool: "bash", input: { command: "npm test" } });
    await a.dispose();
  });

  test("maps a denied permission request to reject_once", async () => {
    const a = agent({ scenario: "permission", check: async () => ({ allow: false, why: "no", endRun: false }) });
    const result = await a.prompt("run tests");
    expect(textOf(result)).toBe("permission:reject-once");
    await a.dispose();
  });

  test("fs reads follow rho's read policy; protected files and symlink targets are denied", async () => {
    const inside = join(workspace, "inside.txt");
    writeFileSync(inside, "inside content");
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "secret");
    const approvals = new Approvals({
      config: { mode: "ask", policy: "", timeoutSeconds: 5, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] } satisfies RhoConfig["approval"],
      ruleFile: new RuleFile(join(dir, "rules.toml")),
      grants: new GrantStore(openDb(":memory:")),
      decider: { decide: async () => ({ verdict: "DENY", reason: "" }) } as ApprovalDecider,
      workspace,
      home: dir,
      protectedFiles: [secret],
      rhoPid: process.pid,
      installPaths: { agentDir: join(dir, "agent") },
      scratchDirs: [],
    });
    approvals.beginRun("sub1", { out: undefined, ownerText: "hi", attended: false });

    const a = agent({
      scenario: "fs",
      env: { ACP_TEST_READ: inside },
      check: (call, o) => approvals.check("sub1", call, o ?? {}),
    });
    expect(textOf(await a.prompt("read"))).toBe("read:inside content");
    await a.dispose();

    const denied = agent({
      scenario: "fs",
      env: { ACP_TEST_READ: secret },
      check: (call, o) => approvals.check("sub1", call, o ?? {}),
    });
    expect(textOf(await denied.prompt("read"))).toContain("read-error:");
    await denied.dispose();

    const outside = join(dir, "outside-read.txt");
    writeFileSync(outside, "outside content");
    const open = agent({
      scenario: "fs",
      env: { ACP_TEST_READ: outside },
      check: (call, o) => approvals.check("sub1", call, o ?? {}),
    });
    expect(textOf(await open.prompt("read"))).toBe("read:outside content");
    await open.dispose();

    const link = join(workspace, "link.txt");
    symlinkSync(secret, link);
    const linked = agent({
      scenario: "fs",
      env: { ACP_TEST_READ: link },
      check: (call, o) => approvals.check("sub1", call, o ?? {}),
    });
    expect(textOf(await linked.prompt("read"))).toContain("read-error:");
    await linked.dispose();
    approvals.endRun("sub1");
  });

  test("fs writes inside the workspace work; outside writes need an approval nobody gives", async () => {
    const inside = join(workspace, "written.txt");
    const outside = join(dir, "outside.txt");
    const approvals = new Approvals({
      config: { mode: "ask", policy: "", timeoutSeconds: 5, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] } satisfies RhoConfig["approval"],
      ruleFile: new RuleFile(join(dir, "rules.toml")),
      grants: new GrantStore(openDb(":memory:")),
      decider: { decide: async () => ({ verdict: "DENY", reason: "" }) } as ApprovalDecider,
      workspace,
      home: dir,
      protectedFiles: [],
      rhoPid: process.pid,
      installPaths: { agentDir: join(dir, "agent") },
      scratchDirs: [],
    });
    approvals.beginRun("sub1", { out: undefined, ownerText: "hi", attended: false });
    const ok = agent({
      scenario: "fs",
      env: { ACP_TEST_WRITE: inside },
      check: (call, o) => approvals.check("sub1", call, o ?? {}),
    });
    expect(textOf(await ok.prompt("write"))).toBe("write:ok");
    expect(readFileSync(inside, "utf8")).toBe("written by acp");
    await ok.dispose();

    const denied = agent({
      scenario: "fs",
      env: { ACP_TEST_WRITE: outside },
      check: (call, o) => approvals.check("sub1", call, o ?? {}),
    });
    expect(textOf(await denied.prompt("write"))).toContain("write-error:");
    await denied.dispose();
    approvals.endRun("sub1");
  });

  test("abort cancels the ACP turn", async () => {
    const lines: string[] = [];
    const a = agent({ scenario: "hang", progress: (l) => lines.push(l) });
    const running = a.prompt("go");
    await waitFor(() => lines.length > 0);
    await a.abort();
    const result = await running;
    expect(result.assistantMessages[0]?.stopReason).toBe("aborted");
    await a.dispose();
  });

  test("steer cancels and prompts again on the same session", async () => {
    const lines: string[] = [];
    const a = agent({ scenario: "steer", progress: (l) => lines.push(l) });
    const running = a.prompt("first message");
    await waitFor(() => lines.length > 0);
    await a.steer("second message");
    const result = await running;
    expect(textOf(result)).toContain("first");
    expect(textOf(result)).toContain("second:second message");
    expect(result.assistantMessages[0]?.stopReason).toBeUndefined();
    await a.dispose();
  });

  test("a crashed child rejects the prompt instead of hanging", async () => {
    const a = agent({ scenario: "crash" });
    await expect(a.prompt("go")).rejects.toThrow(/exited with code 3/);
    await a.dispose();
  });

  test("dispose kills the child process", async () => {
    const a = agent();
    await a.prompt("hi");
    const pid = a.pid!;
    await a.dispose();
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  test("terminal commands run through the approval check", async () => {
    const calls: ToolCall[] = [];
    const a = agent({
      scenario: "terminal",
      check: async (call) => {
        calls.push(call);
        return { allow: true };
      },
    });
    const result = await a.prompt("run it");
    expect(textOf(result)).toContain("terminal:0:");
    expect(textOf(result)).toContain("terminal-output");
    expect(calls[0]).toEqual({ tool: "bash", input: { command: "'printf' 'terminal-output'" } });
    await a.dispose();
  });

  test("a terminal command line with pipes and && is analysed and executed exactly as sent", async () => {
    const calls: ToolCall[] = [];
    const line = "printf 'one\\ntwo\\n' | grep two && printf three";
    const a = agent({
      scenario: "terminal",
      env: { ACP_TERMINAL_PARAMS: JSON.stringify({ command: line, args: [], cwd: process.cwd() }) },
      check: async (call) => {
        calls.push(call);
        return { allow: true };
      },
    });
    const result = await a.prompt("run it");
    expect(textOf(result)).toContain("terminal:0:");
    expect(textOf(result)).toContain("two");
    expect(calls[0]).toEqual({ tool: "bash", input: { command: line } });
    await a.dispose();
  });

  test("terminal args are shell-quoted for both approval and execution", async () => {
    const calls: ToolCall[] = [];
    const a = agent({
      scenario: "terminal",
      env: { ACP_TERMINAL_PARAMS: JSON.stringify({ command: "printf", args: ["%s", "hello world"], cwd: process.cwd() }) },
      check: async (call) => {
        calls.push(call);
        return { allow: true };
      },
    });
    const result = await a.prompt("run it");
    expect(textOf(result)).toContain("terminal:0:hello world");
    expect(calls[0]).toEqual({ tool: "bash", input: { command: "'printf' '%s' 'hello world'" } });
    await a.dispose();
  });

  test("a missing subagent cwd is reported clearly", async () => {
    const a = new AcpAgent({
      name: "fake",
      config: { command: bun, args: [fixture], env: { ACP_SCENARIO: "echo" } },
      workspace,
      hiddenEnv: () => [],
      approvalKey: "sub1",
      cwd: "does-not-exist",
      check: async () => ({ allow: true }),
    });
    await expect(a.prompt("hi")).rejects.toThrow(/cwd .*does not exist or is not a directory/);
    await a.dispose();
  });

  test("a per-subagent cwd is the default terminal cwd", async () => {
    const project = join(workspace, "project");
    mkdirSync(project, { recursive: true });
    const a = new AcpAgent({
      name: "fake",
      config: { command: bun, args: [fixture], env: { ACP_SCENARIO: "terminal", ACP_TERMINAL_PARAMS: JSON.stringify({ command: "pwd" }) } },
      workspace,
      hiddenEnv: () => [],
      approvalKey: "sub1",
      cwd: "project",
      check: async () => ({ allow: true }),
    });
    expect(textOf(await a.prompt("where"))).toContain(`terminal:0:${project}`);
    await a.dispose();
  });

  test("a per-subagent cwd is used for session/new", async () => {
    mkdirSync(join(workspace, "relative-project"), { recursive: true });
    const a = new AcpAgent({
      name: "fake",
      config: { command: bun, args: [fixture], env: { ACP_SCENARIO: "cwd" } },
      workspace,
      hiddenEnv: () => [],
      approvalKey: "sub1",
      cwd: "relative-project",
      check: async () => ({ allow: true }),
    });
    expect(textOf(await a.prompt("where"))).toBe(`cwd:${join(workspace, "relative-project")}`);
    await a.dispose();
  });
});

test("an ACP write takes its undo record between the check and the write", async () => {
  const undo = new UndoStore(join(dir, "undo"));
  const approvals = new Approvals({
    config: { mode: "ask", policy: "", timeoutSeconds: 5, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] } satisfies RhoConfig["approval"],
    ruleFile: new RuleFile(join(dir, "rules.toml")),
    grants: new GrantStore(openDb(":memory:")),
    decider: { decide: async () => ({ verdict: "DENY", reason: "" }) } as ApprovalDecider,
    workspace,
    home: dir,
    protectedFiles: [],
    rhoPid: process.pid,
    installPaths: { agentDir: join(dir, "agent") },
    scratchDirs: [],
    undo,
  });
  approvals.beginRun("sub1", { out: undefined, ownerText: "hi", attended: false });
  const path = join(workspace, "undone.txt");
  writeFileSync(path, "old");
  const a = agent({
    scenario: "fs",
    env: { ACP_TEST_WRITE: path },
    check: (call, o) => approvals.check("sub1", call, o ?? {}),
    completeUndo: (id, ok) => approvals.completeUndo(id, ok),
  });
  expect(textOf(await a.prompt("write"))).toBe("write:ok");
  await a.dispose();
  const [record] = undo.list();
  expect(record).toMatchObject({ path, hasBefore: true, afterHash: sha256Bytes(Buffer.from("written by acp")) });
  expect(undo.revert(record!.id)).toEqual({ ok: true, path, deleted: false });
  expect(readFileSync(path, "utf8")).toBe("old");
});
