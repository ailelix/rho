import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@earendil-works/pi-mcp";
import type { McpServerEntry } from "@earendil-works/pi-coding-agent";
import { gateProblem, gateOutputOf, runGate, type GateOptions, type McpOpener } from "../../../src/cron/watch/gate.ts";
import { STDOUT_MAX } from "../../../src/cron/job.ts";
import type { OpenedMcpClient } from "../../../src/mcp/client.ts";
import type { CronGate } from "../../../src/cron/store.ts";

let dir: string;
let agentDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-gate-"));
  agentDir = join(dir, "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers: { mail: { command: "/bin/true" } } }));
  mkdirSync(join(dir, "cron", "scripts"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const opts = (): GateOptions => ({ dataDir: dir, workspace: dir, env: {}, hiddenEnv: [], agentDir });
const script = (name: string, body: string): string => {
  const p = join(dir, "cron", "scripts", name);
  writeFileSync(p, `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  return name;
};
const gate = (g: CronGate, timeoutSeconds = 5) => ({ gate: g, timeoutSeconds });

const fakeOpen = (result: CallToolResult | (() => Promise<CallToolResult>), closed = { count: 0 }): McpOpener =>
  async (_entry: McpServerEntry, _ms: number): Promise<OpenedMcpClient> => ({
    client: {
      callTool: async () => (typeof result === "function" ? result() : result),
    } as unknown as OpenedMcpClient["client"],
    close: async () => { closed.count++; },
  });

describe("script gate", () => {
  test("each line is output, and the 8 KiB job cap does not apply", async () => {
    const line = "x".repeat(1000);
    script("big.sh", `for i in $(seq 1 20); do echo ${line}; done`);
    const r = await runGate(gate({ type: "script", script: "big.sh" }), opts());
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.output.split("\n")).toHaveLength(20);
    expect(r.output.length).toBeGreaterThan(STDOUT_MAX);
  });

  test("empty output is a successful, empty gate", async () => {
    script("quiet.sh", "true");
    expect(await runGate(gate({ type: "script", script: "quiet.sh" }), opts())).toEqual({ ok: true, output: "" });
  });

  test("a non-zero exit or a missing script is a failure", async () => {
    script("bad.sh", "echo boom >&2; exit 2");
    const failed = await runGate(gate({ type: "script", script: "bad.sh" }), opts());
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error).toContain("exited 2");
    const missing = await runGate(gate({ type: "script", script: "nope.sh" }), opts());
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("script not found");
  });

  test("a timeout is a failure", async () => {
    script("slow.sh", "sleep 5");
    const r = await runGate(gate({ type: "script", script: "slow.sh" }, 0.1), opts());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("timed out");
  });
});

describe("MCP gate", () => {
  const mcp = (server = "mail", tool = "search"): CronGate => ({ type: "mcp", server, tool, args: { query: "bank" } });

  test("text blocks are joined with newlines and the client is closed", async () => {
    const closed = { count: 0 };
    const r = await runGate(gate(mcp()), opts(), fakeOpen({
      content: [{ type: "text", text: "{\"n\":1}" }, { type: "image", data: "", mimeType: "image/png" }, { type: "text", text: "{\"n\":2}" }],
    }, closed));
    expect(r).toEqual({ ok: true, output: "{\"n\":1}\n{\"n\":2}" });
    expect(closed.count).toBe(1);
  });

  test("an isError result is a failure carrying its text", async () => {
    const r = await runGate(gate(mcp()), opts(), fakeOpen({ content: [{ type: "text", text: "no such mailbox" }], isError: true }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("no such mailbox");
  });

  test("a connect failure and a timeout are failures", async () => {
    const connectFailed: McpOpener = async () => { throw new Error("connection refused"); };
    const a = await runGate(gate(mcp()), opts(), connectFailed);
    expect(a.ok).toBe(false);
    if (!a.ok) expect(a.error).toContain("connection refused");

    const authError = Object.assign(new Error("needs-auth"), { name: "McpOAuthAuthorizationRequiredError" });
    const authFailed: McpOpener = async () => { throw authError; };
    const authed = await runGate(gate(mcp()), opts(), authFailed);
    expect(authed.ok).toBe(false);
    if (!authed.ok) {
      expect(authed.error).toContain("this MCP server needs OAuth sign-in, which watch gates do not support yet");
      expect(authed.error).not.toContain("needs-auth");
    }

    const closed = { count: 0 };
    const hang = fakeOpen(() => new Promise(() => {}), closed);
    const b = await runGate(gate(mcp(), 0.1), opts(), hang);
    expect(b.ok).toBe(false);
    if (!b.ok) expect(b.error).toContain("timed out");
  });

  test("an unknown server is a failure before any client opens", async () => {
    let called = false;
    const r = await runGate(gate(mcp("nope")), opts(), async () => { called = true; throw new Error("x"); });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("not configured");
    expect(called).toBe(false);
  });

  test("gateOutputOf ignores non-text blocks", () => {
    expect(gateOutputOf({ content: [{ type: "text", text: "a" }, { type: "resource_link", uri: "file:///x", name: "x" }] })).toBe("a");
  });
});

describe("gateProblem", () => {
  test("validates the script path, the server name and the args shape", () => {
    script("check.sh", "true");
    const o = { dataDir: dir, mcpServers: ["mail"] };
    expect(gateProblem({ type: "script", script: "check.sh" }, o)).toBeUndefined();
    expect(gateProblem({ type: "script", script: "missing.sh" }, o)).toContain("script not found");
    expect(gateProblem({ type: "mcp", server: "mail", tool: "search", args: {} }, o)).toBeUndefined();
    expect(gateProblem({ type: "mcp", server: "nope", tool: "search", args: {} }, o)).toContain("not configured");
    expect(gateProblem({ type: "mcp", server: "mail", tool: "", args: {} }, o)).toContain("server and a tool");
    expect(gateProblem({ type: "mcp", server: "mail", tool: "search", args: [] as unknown as Record<string, unknown> }, o)).toContain("must be an object");
  });
});
