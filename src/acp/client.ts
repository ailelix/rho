/**
 * An ACP subagent: one child process, one ACP session, exposed through rho's Agent interface so the
 * existing subagent machinery (background runs, subagent_send, stop, reports) works unchanged.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { AcpAgentConfig } from "../config/load.ts";
import type { ToolCall } from "../approval/call.ts";
import type { CheckResult } from "../approval/service.ts";
import type { Agent, RunMessages } from "../engine/agent.ts";
import type { BtwSnapshot, ContextSnapshot } from "../engine/context.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { argPreview, stripControls, toolEmoji } from "../utils/tool-format.ts";
import { isRecord } from "../utils/json.ts";
import { JsonRpcConnection, RpcError } from "./rpc.ts";

export interface AcpAgentOptions {
  name: string;
  config: AcpAgentConfig;
  workspace: string;
  /** Variable names the ACP-driven shell must not see (rho's .env secrets and provider keys). */
  hiddenEnv: () => readonly string[];
  /** The approval key the subagent's run is registered under. */
  approvalKey: string;
  /** A per-subagent working directory; relative paths resolve against the workspace. */
  cwd?: string;
  check(call: ToolCall, o?: { signal?: AbortSignal }): Promise<CheckResult>;
  /** Fills or drops the undo record an approved file write took. */
  completeUndo?(id: string, succeeded: boolean): void;
  /** A single line for the parent's progress; one tool call, one completed update or one plan step per line. */
  progress?(line: string): void;
  log?: Logger;
}

interface ContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
}

interface SessionUpdate {
  sessionUpdate: string;
  content?: unknown;
  toolCallId?: string;
  title?: string;
  kind?: string;
  status?: string;
  locations?: { path?: string }[];
  rawInput?: unknown;
  entries?: { content?: string; status?: string; priority?: string }[];
}

interface PermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

interface Terminal {
  proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
  output: string;
  truncated: boolean;
  limit: number;
  done: boolean;
  exitCode: number | null;
}

const KIND_TOOL: Record<string, string> = {
  read: "read", edit: "edit", move: "edit", delete: "edit",
  search: "grep", execute: "bash", fetch: "web_fetch",
};

/** A single shell word; the terminal's approval line and `bash -c` line must be identical. */
function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

function oneLine(text: string): string {
  return text.replace(/\r\n?|\n/g, " ").replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 500);
}

function contentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (isRecord(content) && content.type === "text" && typeof content.text === "string") return content.text;
  if (Array.isArray(content)) {
    const text = content
      .map((part) => isRecord(part) && part.type === "text" && typeof part.text === "string" ? part.text
        : isRecord(part) && isRecord(part.content) && part.content.type === "text" && typeof part.content.text === "string" ? part.content.text
          : "")
      .filter(Boolean)
      .join(" ");
    return text || undefined;
  }
  return undefined;
}

/** The ACP tool call as rho's detail line: the matching rho tool's emoji, `[ACP]`, title and preview. */
function acpToolLine(update: SessionUpdate, known?: SessionUpdate): string {
  const kind = update.kind ?? known?.kind ?? "other";
  const tool = KIND_TOOL[kind] ?? "unknown";
  const title = (update.title ?? known?.title)?.trim() || kind;
  const raw = isRecord(update.rawInput) ? update.rawInput : isRecord(known?.rawInput) ? known.rawInput : {};
  const locations = update.locations ?? known?.locations;
  const path = locations?.find((l) => typeof l.path === "string")?.path;
  const text = contentText(update.content ?? known?.content);
  const preview = argPreview({ ...raw, ...(path ? { path } : {}), ...(text ? { text } : {}) });
  return `${toolEmoji(tool)} [ACP] ${stripControls(title)}: ${preview}`;
}

function planLine(entries: SessionUpdate["entries"]): string | undefined {
  const entry = entries?.find((e) => e.status === "in_progress") ?? entries?.find((e) => e.status === "pending") ?? entries?.[0];
  return entry?.content ? `📋 ${oneLine(entry.content)}` : undefined;
}

/** The tool call as rho's policy sees it: an execute is a bash command, a file tool is that path, the rest a generic call. */
function policyCall(toolCall: Record<string, unknown>): ToolCall {
  const title = typeof toolCall.title === "string" ? toolCall.title : "";
  const kind = typeof toolCall.kind === "string" ? toolCall.kind : "other";
  const raw = toolCall.rawInput && typeof toolCall.rawInput === "object" ? toolCall.rawInput as Record<string, unknown> : {};
  const locations = Array.isArray(toolCall.locations) ? toolCall.locations as { path?: unknown }[] : [];
  const path = typeof locations[0]?.path === "string" ? locations[0].path
    : typeof raw.path === "string" ? raw.path : undefined;
  if (kind === "execute") {
    const command = typeof raw.command === "string"
      ? [raw.command, ...(Array.isArray(raw.args) ? raw.args.filter((a): a is string => typeof a === "string") : [])].join(" ")
      : title;
    return { tool: "bash", input: { command } };
  }
  if (kind === "read" && path) return { tool: "read", input: { path } };
  if ((kind === "edit" || kind === "delete" || kind === "move") && path) return { tool: "write", input: { path, content: "" } };
  if (kind === "fetch") {
    const url = typeof raw.url === "string" ? raw.url : title;
    return { tool: "web_fetch", input: { url } };
  }
  if (kind === "search" && path) return { tool: "grep", input: { path, pattern: "" } };
  return { tool: "acp", input: { title, kind, content: toolCall.content } };
}

export class AcpAgent implements Agent {
  readonly modelRef: string;
  private conn: JsonRpcConnection | undefined;
  private sessionId: string | undefined;
  private active = false;
  private aborted = false;
  private cancelled = false;
  private turnText = "";
  private steerQueue: string[] = [];
  private readonly toolCalls = new Map<string, { update: SessionUpdate; line: string }>();
  private readonly terminals = new Map<string, Terminal>();
  private nextTerminal = 1;
  private imageSupported = false;
  private closed = false;
  private exitReason: string | undefined;
  private readonly log: Logger;
  private readonly cwd: string;

  constructor(private readonly o: AcpAgentOptions) {
    this.modelRef = `acp:${o.name}`;
    this.log = o.log ?? defaultLog;
    const requested = o.cwd ? (isAbsolute(o.cwd) ? o.cwd : resolve(o.workspace, o.cwd)) : undefined;
    this.cwd = requested ?? o.config.cwd ?? o.workspace;
  }

  get isStreaming(): boolean {
    return this.active;
  }

  get sessionFile(): string | undefined {
    return undefined;
  }

  /** The child's pid once spawned; exposed for tests that check the process was really killed. */
  get pid(): number | undefined {
    return this.conn?.pid;
  }

  async prompt(text: string, images?: ImageContent[]): Promise<RunMessages> {
    await this.ensureSession();
    if (this.active) throw new Error(`ACP agent ${this.o.name} is already running a prompt.`);
    this.active = true;
    this.aborted = false;
    this.cancelled = false;
    this.turnText = "";
    this.toolCalls.clear();
    let output = "";
    let current = text;
    let currentImages = images;
    try {
      for (;;) {
        const prompt: ContentBlock[] = [{ type: "text", text: current }];
        if (currentImages?.length) {
          if (this.imageSupported) prompt.push(...currentImages.map((i) => ({ type: "image", data: i.data, mimeType: i.mimeType })));
          else prompt.push({ type: "text", text: `[${currentImages.length} image(s) omitted: this agent does not accept images]` });
        }
        this.turnText = "";
        const result = await this.conn!.request<{ stopReason?: string }>("session/prompt", {
          sessionId: this.sessionId,
          prompt,
        });
        output += this.turnText;
        if (result?.stopReason === "cancelled" && this.steerQueue.length > 0 && !this.aborted) {
          current = this.steerQueue.shift()!;
          currentImages = undefined;
          continue;
        }
        if (result?.stopReason === "cancelled") this.cancelled = true;
        break;
      }
      const stopped = this.aborted || this.cancelled;
      return {
        assistantMessages: [{
          role: "assistant",
          content: [{ type: "text", text: output }],
          ...(stopped ? { stopReason: "aborted" } : {}),
        }],
      };
    } finally {
      this.active = false;
    }
  }

  /** ACP has no in-turn steer: cancel the turn, then prompt again on the same session with the new message. */
  async steer(text: string): Promise<void> {
    if (!this.active) throw new Error(`ACP agent ${this.o.name} is not running.`);
    this.steerQueue.push(text);
    this.conn?.notify("session/cancel", { sessionId: this.sessionId });
  }

  async abort(): Promise<void> {
    this.aborted = true;
    this.steerQueue = [];
    if (this.active) this.conn?.notify("session/cancel", { sessionId: this.sessionId });
  }

  async setModel(): Promise<void> {
    throw new Error(`ACP agent ${this.o.name} uses its own model.`);
  }

  contextTokens(): number | null {
    return null;
  }

  contextWindow(): number | null {
    return null;
  }

  /** ACP agents are subagents, so /context and /btw never inspect them; the interface still needs a value. */
  contextSnapshot(fallbackWindow?: number | null): ContextSnapshot {
    return { tokens: null, contextWindow: fallbackWindow ?? null, systemSections: {}, activeTools: [], deferredTools: 0, messages: [] };
  }

  btwSnapshot(): BtwSnapshot {
    return { systemPrompt: "", messages: [], model: { provider: "acp", model: this.o.name } };
  }

  async compact(): Promise<void> {}

  async reload(): Promise<void> {}

  async dispose(): Promise<void> {
    this.closed = true;
    if (this.active) this.conn?.notify("session/cancel", { sessionId: this.sessionId });
    for (const t of this.terminals.values()) {
      try { t.proc.kill("SIGKILL"); } catch { /* already exited */ }
    }
    this.terminals.clear();
    const conn = this.conn;
    this.conn = undefined;
    await conn?.close();
  }

  private async ensureSession(): Promise<void> {
    if (this.closed) throw new Error(`ACP agent ${this.o.name} was closed.`);
    if (this.exitReason) throw new Error(this.exitReason);
    if (this.conn && this.sessionId) return;
    if (this.conn) throw new Error(this.exitReason ?? `ACP agent ${this.o.name} is not ready.`);
    try {
      if (!statSync(this.cwd).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new Error(`ACP agent ${this.o.name}: cwd ${this.cwd} does not exist or is not a directory`);
    }

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const name of this.o.hiddenEnv()) delete env[name];
    Object.assign(env, this.o.config.env);

    const conn = new JsonRpcConnection({
      command: this.o.config.command,
      args: this.o.config.args,
      cwd: this.cwd,
      env,
      onNotification: (method, params) => this.notification(method, params),
      onStderr: (line) => this.log.debug(`acp ${this.o.name}: ${line}`, "acp"),
      onExit: (reason) => {
        this.exitReason = reason;
        if (!this.closed) this.log.warn(reason, "acp");
      },
    });
    this.conn = conn;
    conn.onRequest("fs/read_text_file", (p) => this.readTextFile(p as Record<string, unknown>));
    conn.onRequest("fs/write_text_file", (p) => this.writeTextFile(p as Record<string, unknown>));
    conn.onRequest("session/request_permission", (p) => this.requestPermission(p as Record<string, unknown>));
    conn.onRequest("terminal/create", (p) => this.createTerminal(p as Record<string, unknown>));
    conn.onRequest("terminal/output", (p) => this.terminalOutput(p as Record<string, unknown>));
    conn.onRequest("terminal/wait_for_exit", (p) => this.terminalWait(p as Record<string, unknown>));
    conn.onRequest("terminal/kill", (p) => this.terminalKill(p as Record<string, unknown>));
    conn.onRequest("terminal/release", (p) => this.terminalRelease(p as Record<string, unknown>));

    try {
      const init = await conn.request<{
        protocolVersion?: number;
        agentCapabilities?: { promptCapabilities?: { image?: boolean } };
      }>("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: "rho", title: "rho", version: "1.0.0" },
      });
      this.imageSupported = init?.agentCapabilities?.promptCapabilities?.image === true;
      const created = await conn.request<{ sessionId?: string }>("session/new", {
        cwd: this.cwd,
        mcpServers: [],
      });
      if (!created?.sessionId) throw new Error("ACP agent returned no sessionId");
      this.sessionId = created.sessionId;
    } catch (e) {
      this.conn = undefined;
      await conn.close().catch(() => {});
      throw e;
    }
  }

  private notification(method: string, params: unknown): void {
    if (method !== "session/update") return;
    const update = (params as { update?: SessionUpdate } | undefined)?.update;
    if (!update) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (isRecord(update.content) && update.content.type === "text" && typeof update.content.text === "string") this.turnText += update.content.text;
        return;
      case "tool_call": {
        const line = acpToolLine(update);
        if (update.toolCallId) this.toolCalls.set(update.toolCallId, { update, line });
        this.o.progress?.(line);
        return;
      }
      case "tool_call_update": {
        if (update.status !== "completed" && update.status !== "failed") return;
        const known = update.toolCallId ? this.toolCalls.get(update.toolCallId) : undefined;
        const line = acpToolLine(update, known?.update);
        if (line !== known?.line) this.o.progress?.(line);
        return;
      }
      case "plan": {
        const line = planLine(update.entries);
        if (line) this.o.progress?.(`📋 [ACP] ${oneLine(line.replace(/^📋\s*/, ""))}`);
        return;
      }
      default:
        return;
    }
  }

  private async requestPermission(params: Record<string, unknown>): Promise<unknown> {
    if (this.aborted) return { outcome: { outcome: "cancelled" } };
    const raw = params.toolCall && typeof params.toolCall === "object" ? params.toolCall as Record<string, unknown> : {};
    const call = policyCall(raw);
    let allowed = false;
    try {
      const result = await this.o.check(call);
      allowed = result.allow;
    } catch {
      allowed = false;
    }
    const options = (Array.isArray(params.options) ? params.options : []) as PermissionOption[];
    const pick = allowed
      ? options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always")
      : options.find((o) => o.kind === "reject_once") ?? options.find((o) => o.kind === "reject_always");
    if (!pick) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: pick.optionId } };
  }

  private requirePath(raw: unknown): string {
    if (typeof raw !== "string" || raw === "") throw new RpcError(-32602, "path is required");
    return isAbsolute(raw) ? resolve(raw) : resolve(this.o.workspace, raw);
  }

  private async readTextFile(params: Record<string, unknown>): Promise<{ content: string }> {
    const path = this.requirePath(params.path);
    // The same policy as rho's read tool: protected files and credentials ask/deny; outside the workspace is fine.
    const result = await this.o.check({ tool: "read", input: { path } });
    if (!result.allow) throw new RpcError(-32001, result.why);
    let content: string;
    try {
      content = readFileSync(path, "utf8");
    } catch (e) {
      throw new RpcError(-32001, e instanceof Error ? e.message : String(e));
    }
    const line = typeof params.line === "number" && params.line > 0 ? Math.floor(params.line) : undefined;
    const limit = typeof params.limit === "number" && params.limit >= 0 ? Math.floor(params.limit) : undefined;
    if (line !== undefined || limit !== undefined) {
      const lines = content.split("\n");
      const start = (line ?? 1) - 1;
      content = lines.slice(start, limit === undefined ? undefined : start + limit).join("\n");
    }
    return { content };
  }

  private async writeTextFile(params: Record<string, unknown>): Promise<Record<string, never>> {
    const path = this.requirePath(params.path);
    if (typeof params.content !== "string") throw new RpcError(-32602, "content is required");
    const result = await this.o.check({ tool: "write", input: { path, content: params.content } });
    if (!result.allow) throw new RpcError(-32001, result.why);
    const undoId = result.undoId;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, params.content, "utf8");
    } catch (e) {
      if (undoId !== undefined) this.o.completeUndo?.(undoId, false);
      throw new RpcError(-32001, e instanceof Error ? e.message : String(e));
    }
    if (undoId !== undefined) this.o.completeUndo?.(undoId, true);
    return {};
  }

  private terminal(params: Record<string, unknown>): Terminal {
    const id = String(params.terminalId ?? "");
    const t = this.terminals.get(id);
    if (!t) throw new RpcError(-32602, `unknown terminal ${id}`);
    return t;
  }

  private async createTerminal(params: Record<string, unknown>): Promise<{ terminalId: string }> {
    const command = typeof params.command === "string" ? params.command : "";
    if (!command) throw new RpcError(-32602, "command is required");
    const args = Array.isArray(params.args) ? params.args.filter((a): a is string => typeof a === "string") : [];
    const cwd = typeof params.cwd === "string" ? (isAbsolute(params.cwd) ? params.cwd : resolve(this.cwd, params.cwd)) : this.cwd;
    // ACP agents may send a whole shell line with no args (kiro does), or separate args; both run through bash -c.
    const line = args.length > 0 ? [command, ...args].map(shellQuote).join(" ") : command;
    const result = await this.o.check({ tool: "bash", input: { command: line } });
    if (!result.allow) throw new RpcError(-32001, result.why);

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    for (const name of this.o.hiddenEnv()) delete env[name];
    if (Array.isArray(params.env)) {
      for (const item of params.env) {
        if (item && typeof item === "object") {
          const { name, value } = item as { name?: unknown; value?: unknown };
          if (typeof name === "string" && typeof value === "string") env[name] = value;
        }
      }
    }
    const proc = Bun.spawn({
      cmd: ["bash", "-c", line],
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const limit = typeof params.outputByteLimit === "number" && params.outputByteLimit > 0 ? Math.floor(params.outputByteLimit) : 1_048_576;
    const id = `term_${this.nextTerminal++}`;
    const terminal: Terminal = { proc, output: "", truncated: false, limit, done: false, exitCode: null };
    this.terminals.set(id, terminal);
    const append = (text: string) => {
      terminal.output += text;
      if (terminal.output.length > terminal.limit) {
        terminal.output = terminal.output.slice(terminal.output.length - terminal.limit);
        terminal.truncated = true;
      }
    };
    for (const stream of [proc.stdout, proc.stderr]) {
      void (async () => {
        const decoder = new TextDecoder();
        try {
          for await (const chunk of stream) append(decoder.decode(chunk, { stream: true }));
        } catch {
          /* the exit status says how it ended */
        }
      })();
    }
    void proc.exited.then((code) => {
      terminal.exitCode = code ?? null;
      terminal.done = true;
    });
    return { terminalId: id };
  }

  private terminalOutput(params: Record<string, unknown>): Record<string, unknown> {
    const t = this.terminal(params);
    return {
      output: t.output,
      truncated: t.truncated,
      ...(t.done ? { exitStatus: { exitCode: t.exitCode, signal: null } } : {}),
    };
  }

  private async terminalWait(params: Record<string, unknown>): Promise<{ exitCode: number | null; signal: null }> {
    const t = this.terminal(params);
    const code = await t.proc.exited;
    t.exitCode = code ?? null;
    t.done = true;
    return { exitCode: t.exitCode, signal: null };
  }

  private terminalKill(params: Record<string, unknown>): Record<string, never> {
    const t = this.terminal(params);
    if (!t.done) {
      try { t.proc.kill(); } catch { /* already exited */ }
    }
    return {};
  }

  private terminalRelease(params: Record<string, unknown>): Record<string, never> {
    const t = this.terminal(params);
    if (!t.done) {
      try { t.proc.kill("SIGKILL"); } catch { /* already exited */ }
    }
    this.terminals.delete(String(params.terminalId));
    return {};
  }
}
