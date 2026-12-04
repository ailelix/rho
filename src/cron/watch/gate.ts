/**
 * A watch's gate: the cheap, token-free poll. A script gate follows the job rules exactly (same path
 * resolution, timeout and filtered environment) without the 8 KiB output cap, because its output is split
 * into items. An MCP gate opens a short-lived client for one fixed tool call.
 */
import { McpAuthRequiredError, type CallToolResult } from "@earendil-works/pi-mcp";
import type { McpServerEntry } from "@earendil-works/pi-coding-agent";
import type { CronGate } from "../store.ts";
import { checkScript, resolveScript, runJob } from "../job.ts";
import { openMcpClient, type OpenedMcpClient } from "../../mcp/client.ts";
import { loadRhoMcpConfig } from "../../mcp/config.ts";

/** A gate's output is split, not posted: 1 MiB is the largest a single check may accumulate. */
export const GATE_STDOUT_MAX = 1024 * 1024;

export type GateResult = { ok: true; output: string } | { ok: false; error: string };

export interface GateOptions {
  dataDir: string;
  workspace: string;
  env: Record<string, string | undefined>;
  hiddenEnv: readonly string[] | (() => readonly string[]);
  agentDir: string;
  /** The `.env` merged into MCP transport resolution. */
  envFile?: string;
  /** Where an MCP server's relative cwd resolves. */
  cwd?: string;
}

/** An MCP client as the gate uses it, injectable so the gate's rules can be tested without a server. */
export type McpOpener = (entry: McpServerEntry, timeoutMs: number) => Promise<OpenedMcpClient>;

/** The text blocks of a tool result joined with newlines, as the plan defines a gate's output. */
export function gateOutputOf(result: CallToolResult): string {
  return result.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A gate has no session OAuth credential store, so a sign-in-only server is a known unsupported case. */
const OAUTH_GATE_MESSAGE = "this MCP server needs OAuth sign-in, which watch gates do not support yet";

function isAuthRequired(e: unknown): boolean {
  if (e instanceof McpAuthRequiredError) return true;
  if (!(e instanceof Error)) return false;
  return e.name === "McpOAuthAuthorizationRequiredError"
    || /needs-auth|needs sign-in|authentication required/i.test(e.message);
}

/** Runs the configured gate; never throws, because a failure is a state the owner is told about. */
export async function runGate(
  entry: { gate?: CronGate; timeoutSeconds: number },
  o: GateOptions,
  opener?: McpOpener,
): Promise<GateResult> {
  const gate = entry.gate;
  if (!gate) return { ok: false, error: "the watch has no gate" };
  return gate.type === "script" ? runScriptGate(gate.script, entry.timeoutSeconds, o) : runMcpGate(gate, entry.timeoutSeconds, o, opener);
}

function runScriptGate(scriptName: string, timeoutSeconds: number, o: GateOptions): Promise<GateResult> {
  const script = resolveScript(scriptName, o.dataDir);
  const problem = checkScript(script);
  if (problem) return Promise.resolve({ ok: false, error: problem });
  return runJob({
    script,
    workspace: o.workspace,
    timeoutSeconds,
    env: o.env,
    hiddenEnv: o.hiddenEnv,
    stdoutMax: GATE_STDOUT_MAX,
  }).then((r) => {
    switch (r.kind) {
      case "silent": return { ok: true, output: "" };
      case "output": return { ok: true, output: r.text };
      case "failed": return { ok: false, error: r.text };
      case "timeout": return { ok: false, error: `gate timed out after ${r.seconds} seconds` };
    }
  });
}

async function runMcpGate(
  gate: Extract<CronGate, { type: "mcp" }>,
  timeoutSeconds: number,
  o: GateOptions,
  opener?: McpOpener,
): Promise<GateResult> {
  const loaded = loadRhoMcpConfig(o.agentDir);
  const entry = loaded.servers.find((s) => s.name === gate.server);
  if (!entry) {
    const configError = loaded.errors.find((e) => e.includes(`"${gate.server}"`)) ?? loaded.errors[0];
    return { ok: false, error: configError ? `MCP server "${gate.server}" is not usable: ${configError}` : `MCP server "${gate.server}" is not configured in mcp.json` };
  }
  const timeoutMs = timeoutSeconds * 1000;
  const open: McpOpener = opener ?? ((server, ms) => openMcpClient(server, {
    cwd: o.cwd ?? o.workspace,
    ...(o.envFile ? { envFile: o.envFile } : {}),
    env: o.env,
    requestTimeoutMs: ms,
  }));
  let opened: OpenedMcpClient | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  try {
    const work = (async () => {
      opened = await open(entry, timeoutMs);
      // A connect that completes after the deadline must not hold its transport open.
      if (timedOut) { void opened.close().catch(() => {}); return undefined; }
      return opened.client.callTool(gate.tool, gate.args, { timeoutMs });
    })();
    work.catch(() => {});
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`timed out after ${timeoutSeconds} seconds`));
      }, timeoutMs);
      timer.unref?.();
    });
    const result = await Promise.race([work, deadline]);
    if (!result) return { ok: false, error: `MCP gate ${gate.server}.${gate.tool} failed: timed out after ${timeoutSeconds} seconds` };
    if (result.isError) {
      const text = gateOutputOf(result).trim();
      return { ok: false, error: text ? `MCP tool ${gate.server}.${gate.tool} failed: ${text}` : `MCP tool ${gate.server}.${gate.tool} failed` };
    }
    return { ok: true, output: gateOutputOf(result) };
  } catch (e) {
    if (isAuthRequired(e)) return { ok: false, error: `MCP gate ${gate.server}.${gate.tool} failed: ${OAUTH_GATE_MESSAGE}` };
    return { ok: false, error: `MCP gate ${gate.server}.${gate.tool} failed: ${errMsg(e)}` };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // A timed-out connect may still be pending; closing releases its transport without delaying the check.
    if (opened) void opened.close().catch(() => {});
  }
}

/** Reads a gate from untrusted tool or WebUI input; a string is the reason it is not a gate. */
export function parseGate(value: unknown): CronGate | string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "gate must be an object";
  const v = value as Record<string, unknown>;
  if (v.type === "script") {
    if (typeof v.script !== "string" || !v.script.trim()) return "a script gate needs a script name";
    return { type: "script", script: v.script.trim() };
  }
  if (v.type === "mcp") {
    if (typeof v.server !== "string" || !v.server.trim()) return "an MCP gate needs a server";
    if (typeof v.tool !== "string" || !v.tool.trim()) return "an MCP gate needs a tool";
    const args = v.args === undefined ? {} : v.args;
    if (typeof args !== "object" || args === null || Array.isArray(args)) return "an MCP gate's args must be an object";
    return { type: "mcp", server: v.server.trim(), tool: v.tool.trim(), args: args as Record<string, unknown> };
  }
  return 'gate type must be "mcp" or "script"';
}

/** Why a gate can or cannot be saved; used by `cron_add`, `cron_edit` and the WebUI. */
export function gateProblem(gate: CronGate, o: { dataDir: string; mcpServers: readonly string[] }): string | undefined {
  if (gate.type === "script") {
    if (!gate.script.trim()) return "a script gate needs a script name";
    return checkScript(resolveScript(gate.script, o.dataDir));
  }
  if (!gate.server.trim() || !gate.tool.trim()) return "an MCP gate needs a server and a tool";
  if (!o.mcpServers.includes(gate.server)) return `MCP server "${gate.server}" is not configured in mcp.json`;
  if (typeof gate.args !== "object" || gate.args === null || Array.isArray(gate.args)) return "an MCP gate's args must be an object";
  return undefined;
}
