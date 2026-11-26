/**
 * Rho's MCP transport wrapper and connection state tracker:
 * - Filters stdio server environments to OS basics + explicitly declared server `env` keys (`inheritEnv: false`).
 * - Resolves `${VAR}`, `$VAR`, and `!command` config values against process env merged with fresh `.env`.
 * - Observes `initialize`, paginated `tools/list`, errors, auth challenges, stderr tails, and closes cleanly.
 */
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type AuthProvider, isJsonRpcRequest, isJsonRpcResponse, type JsonRpcId, type JsonRpcMessage,
  McpAuthRequiredError, McpHttpError, type McpTransport, type McpTransportSendOptions,
  StdioTransport, StreamableHttpTransport,
} from "@earendil-works/pi-mcp";
import type { LoadedMcpConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";
import { loadDotenv } from "../config/load.ts";

/** Standard non-secret variables passed to every stdio MCP server; everything else must be listed in its `env`. */
export const ALLOWLIST_EXACT = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TMPDIR", "TZ"]);
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const TEMPLATE_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TEMPLATE_ENV_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
const STDERR_TAIL_CHARS = 2_000;
/** HTTP transient retries in pi-mcp runtime are at 250ms and 1000ms. */
const HTTP_RETRY_GRACE_MS = [450, 1200] as const;

export function passesToEveryServer(name: string): boolean {
  return ENV_NAME.test(name) && (ALLOWLIST_EXACT.has(name) || name.startsWith("LC_"));
}

/** Filters `source` down to the OS allowlist plus `keep`. */
export function filterMcpEnv(
  source: NodeJS.ProcessEnv | Record<string, string | undefined>,
  keep: readonly string[] = [],
): Record<string, string> {
  const allow = new Set(keep);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (passesToEveryServer(k) || allow.has(k)) out[k] = v;
  }
  return out;
}

function resolveTemplateValue(raw: string, env: Record<string, string | undefined>): { value?: string; missing: string[] } {
  let out = "";
  const missing: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const dollar = raw.indexOf("$", i);
    if (dollar < 0) { out += raw.slice(i); break; }
    out += raw.slice(i, dollar);
    const next = raw[dollar + 1];
    if (next === "$" || next === "!") { out += next; i = dollar + 2; continue; }
    if (next === "{") {
      const end = raw.indexOf("}", dollar + 2);
      if (end >= 0) {
        const name = raw.slice(dollar + 2, end);
        if (TEMPLATE_ENV_RE.test(name)) {
          const val = env[name] || undefined;
          if (val === undefined) missing.push(name);
          else out += val;
          i = end + 1;
          continue;
        }
        out += raw.slice(dollar, end + 1);
        i = end + 1;
        continue;
      }
      out += "$";
      i = dollar + 1;
      continue;
    }
    const m = raw.slice(dollar + 1).match(TEMPLATE_ENV_PREFIX_RE);
    if (m) {
      const name = m[0]!;
      const val = env[name] || undefined;
      if (val === undefined) missing.push(name);
      else out += val;
      i = dollar + 1 + name.length;
      continue;
    }
    out += "$";
    i = dollar + 1;
  }
  return missing.length > 0 ? { missing: [...new Set(missing)] } : { value: out, missing: [] };
}

/** Resolves a header or env string (`!command`, `${VAR}`, `$VAR`, or literal) against `env`. */
export function resolveMcpConfigValue(raw: string, description: string, env: Record<string, string | undefined> = process.env): string {
  if (raw.startsWith("!")) {
    try {
      const out = execSync(raw.slice(1), {
        encoding: "utf8",
        timeout: 10_000,
        env: filterMcpEnv(env, []),
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (out !== "") return out;
    } catch { /* throw standard message below */ }
    throw new Error(`Failed to resolve ${description} from shell command: ${raw.slice(1)}`);
  }
  const res = resolveTemplateValue(raw, env);
  if (res.value !== undefined) return res.value;
  if (res.missing.length === 1) throw new Error(`Failed to resolve ${description} from environment variable: ${res.missing[0]}`);
  if (res.missing.length > 1) throw new Error(`Failed to resolve ${description} from environment variables: ${res.missing.join(", ")}`);
  throw new Error(`Failed to resolve ${description}`);
}

/** Builds a filtered stdio env: OS allowlist plus resolved `configEnv` entries (with `inheritEnv: false`). */
export function buildStdioEnv(
  name: string,
  configEnv: Record<string, string> | undefined,
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> {
  const out = filterMcpEnv(baseEnv, []);
  for (const [k, v] of Object.entries(configEnv ?? {})) {
    out[k] = resolveMcpConfigValue(v, `MCP server "${name}" env "${k}"`, baseEnv);
  }
  return out;
}

export function resolveMcpHeaders(
  name: string,
  headers: Record<string, string> | undefined,
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const resolved: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    resolved[k] = resolveMcpConfigValue(v, `MCP server "${name}" header "${k}"`, baseEnv);
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) return join(homedir(), value.slice(2));
  return value;
}

function effectiveEnv(envFile: string | undefined, baseEnv: Record<string, string | undefined>): Record<string, string | undefined> {
  if (!envFile) return baseEnv;
  const merged = { ...baseEnv };
  loadDotenv(envFile, merged);
  return merged;
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const firstLine = (s: string): string => s.split("\n", 1)[0] ?? s;
const sliceTail = (s: string, max: number): string => (s.length <= max ? s : s.slice(-max));

const isAuthError = (e: unknown): boolean =>
  e instanceof McpAuthRequiredError || (e instanceof Error && e.name === "McpOAuthAuthorizationRequiredError");

const isTransientHttpError = (e: unknown): boolean =>
  e instanceof TypeError || (e instanceof McpHttpError && (e.status === 408 || e.status === 429 || (e.status >= 500 && e.status !== 501)));

export type McpState = "connecting" | "connected" | "failed" | "needs-auth" | "disconnected";

export interface McpServerStatus {
  name: string;
  state: McpState;
  tools?: number;
  error?: string;
}

export interface McpStatusSnapshot {
  configErrors: string[];
  servers: McpServerStatus[];
}

export function formatMcpLines(snap: McpStatusSnapshot): string[] {
  const lines: string[] = [];
  for (const err of snap.configErrors) lines.push(`config error: ${firstLine(err)}`);
  for (const s of snap.servers) {
    if (s.state === "connected") {
      const n = s.tools ?? 0;
      lines.push(`${s.name}: connected (${n} ${n === 1 ? "tool" : "tools"})`);
    } else if (s.state === "connecting") {
      lines.push(`${s.name}: connecting`);
    } else if (s.state === "needs-auth") {
      lines.push(`${s.name}: failed (${firstLine(s.error ?? "requires sign-in")})`);
    } else {
      lines.push(`${s.name}: ${s.state} (${firstLine(s.error ?? "unknown error")})`);
    }
  }
  return lines;
}

export function formatMcpReport(snap: McpStatusSnapshot): string | undefined {
  if (snap.configErrors.length === 0 && snap.servers.length === 0) return undefined;
  return `MCP servers:\n${formatMcpLines(snap).map((l) => `  ${l}`).join("\n")}`;
}

interface TrackedServer {
  name: string;
  state: McpState;
  tools?: number;
  error?: string;
  attemptNum: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

/** Observes MCP startup/reload connect states and stderr/protocol failures across wrapped transports. */
export class McpStatusTracker {
  private gen = 0;
  private reloading = false;
  private disposed = false;
  private configErrors: string[] = [];
  private servers = new Map<string, TrackedServer>();
  private waiters: Array<() => void> = [];
  private readonly envFile: string | undefined;
  private readonly baseEnv: Record<string, string | undefined>;

  constructor(options: { envFile?: string; env?: Record<string, string | undefined> } = {}) {
    this.envFile = options.envFile;
    this.baseEnv = options.env ?? process.env;
  }

  beginReload(): void {
    this.reloading = true;
    for (const s of this.servers.values()) {
      if (s.retryTimer !== undefined) { clearTimeout(s.retryTimer); s.retryTimer = undefined; }
    }
  }

  endReload(): void {
    this.reloading = false;
  }

  beginSession(loaded: LoadedMcpConfig): void {
    this.gen++;
    this.reloading = false;
    this.disposed = false;
    for (const s of this.servers.values()) {
      if (s.retryTimer !== undefined) { clearTimeout(s.retryTimer); s.retryTimer = undefined; }
    }
    this.configErrors = [...loaded.errors];
    this.servers.clear();
    for (const entry of loaded.servers) {
      if (entry.config.enabled === false) continue;
      this.servers.set(entry.name, { name: entry.name, state: "connecting", attemptNum: 0 });
    }
    this.notifyIfSettled();
  }

  dispose(): void {
    this.disposed = true;
    for (const s of this.servers.values()) {
      if (s.retryTimer !== undefined) { clearTimeout(s.retryTimer); s.retryTimer = undefined; }
    }
    this.flushWaiters();
  }

  snapshot(): McpStatusSnapshot {
    return {
      configErrors: [...this.configErrors],
      servers: [...this.servers.values()].map((s) => ({
        name: s.name,
        state: s.state,
        ...(s.tools !== undefined ? { tools: s.tools } : {}),
        ...(s.error !== undefined ? { error: s.error } : {}),
      })),
    };
  }

  private isSettled(): boolean {
    if (this.disposed) return true;
    for (const s of this.servers.values()) {
      if (s.state === "connecting" || s.retryTimer !== undefined) return false;
    }
    return true;
  }

  private flushWaiters(): void {
    const list = this.waiters.splice(0, this.waiters.length);
    for (const fn of list) fn();
  }

  private notifyIfSettled(): void {
    if (this.isSettled()) this.flushWaiters();
  }

  /** Waits until all enabled servers finish connecting or failing (or timeout elapses). */
  async waitForSettled(timeoutMs = 10_000): Promise<McpStatusSnapshot> {
    if (this.isSettled() || timeoutMs <= 0) return this.snapshot();
    await new Promise<void>((resolveWait) => {
      const done = () => { clearTimeout(timer); resolveWait(); };
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(done);
        if (i >= 0) this.waiters.splice(i, 1);
        resolveWait();
      }, timeoutMs);
      this.waiters.push(done);
    });
    return this.snapshot();
  }

  wrapTransport(entry: McpServerEntry, cwd: string, authProvider: AuthProvider | undefined): McpTransport {
    const gen = this.gen;
    let rec = this.servers.get(entry.name);
    if (!rec) {
      rec = { name: entry.name, state: "connecting", attemptNum: 0 };
      this.servers.set(entry.name, rec);
    }
    if (rec.retryTimer !== undefined) { clearTimeout(rec.retryTimer); rec.retryTimer = undefined; }
    rec.attemptNum++;
    const attemptNum = rec.attemptNum;
    rec.state = "connecting";
    rec.tools = undefined;
    rec.error = undefined;

    const env = effectiveEnv(this.envFile, this.baseEnv);
    const provider = "url" in entry.config ? entry.config.auth?.provider : undefined;
    const isHttp = "url" in entry.config;
    const isActiveAttempt = () => !this.disposed && !this.reloading && this.gen === gen && rec!.attemptNum === attemptNum;

    const obs = new AttemptObserver({
      isHttp,
      attemptNum,
      authMessage: provider ? `Requires sign-in (run /login ${provider})` : "Authentication required (check credentials or headers)",
      onConnected: (tools) => {
        if (!isActiveAttempt()) return;
        rec!.state = "connected";
        rec!.tools = tools;
        rec!.error = undefined;
        this.notifyIfSettled();
      },
      onNeedsAuth: (msg) => {
        if (!isActiveAttempt()) return;
        rec!.state = "needs-auth";
        rec!.error = msg;
        this.notifyIfSettled();
      },
      onFailed: (msg, retryDelayMs) => {
        if (!isActiveAttempt()) return;
        if (retryDelayMs !== undefined) {
          rec!.retryTimer = setTimeout(() => {
            rec!.retryTimer = undefined;
            if (!isActiveAttempt()) return;
            rec!.state = "failed";
            rec!.error = msg;
            this.notifyIfSettled();
          }, retryDelayMs);
          return;
        }
        rec!.state = "failed";
        rec!.error = msg;
        this.notifyIfSettled();
      },
      onDisconnected: (msg) => {
        if (!isActiveAttempt()) return;
        rec!.state = "disconnected";
        rec!.error = msg;
        this.notifyIfSettled();
      },
    });

    try {
      if ("url" in entry.config) {
        const headers = resolveMcpHeaders(entry.name, entry.config.headers, env);
        return new MonitoredHttpTransport({ url: entry.config.url, headers, authProvider }, obs);
      }
      const stdioEnv = buildStdioEnv(entry.name, entry.config.env, env);
      return new MonitoredStdioTransport(
        {
          command: expandHome(entry.config.command),
          args: entry.config.args?.map(expandHome),
          cwd: resolve(cwd, expandHome(entry.config.cwd ?? ".")),
          env: stdioEnv,
          inheritEnv: false,
          stderr: "pipe",
        },
        obs,
      );
    } catch (e) {
      obs.failImmediately(errorMessage(e));
      throw e;
    }
  }
}

interface ObserverCallbacks {
  isHttp: boolean;
  attemptNum: number;
  authMessage: string;
  onConnected(tools: number): void;
  onNeedsAuth(msg: string): void;
  onFailed(msg: string, retryDelayMs?: number): void;
  onDisconnected(msg: string): void;
}

class AttemptObserver {
  private initId: JsonRpcId | undefined;
  private initDone = false;
  private hasToolsCapability = false;
  private readonly toolsListIds = new Set<JsonRpcId>();
  private toolCount = 0;
  private lastError: unknown;
  private connected = false;
  private settled = false;
  private closedByClient = false;

  constructor(private readonly cb: ObserverCallbacks) {}

  attach(transport: McpTransport, getStderr?: () => string): void {
    transport.onMessage((msg) => this.handleMessage(msg));
    transport.onError((err) => { this.lastError = err; });
    transport.onClose(() => this.handleClose(getStderr?.()));
  }

  beforeSend(msg: JsonRpcMessage): void {
    if (isJsonRpcRequest(msg)) {
      if (msg.method === "initialize") this.initId = msg.id;
      else if (msg.method === "tools/list") this.toolsListIds.add(msg.id);
    }
  }

  afterSend(msg: JsonRpcMessage): void {
    if (!isJsonRpcRequest(msg) && !isJsonRpcResponse(msg) && msg.method === "notifications/initialized") {
      if (this.initDone && !this.hasToolsCapability) this.markConnected(0);
    }
  }

  handleSendError(err: unknown, stderr?: string): void {
    this.lastError = err;
    this.failWith(err, stderr, true);
  }

  handleStartError(err: unknown, stderr?: string): void {
    this.lastError = err;
    this.failWith(err, stderr, true);
  }

  handleBeforeClose(stderr?: string): void {
    this.closedByClient = true;
    if (!this.settled && !this.connected) {
      this.failWith(this.lastError ?? new Error("Connection closed"), stderr, false);
    }
  }

  failImmediately(msg: string): void {
    if (this.settled) return;
    this.settled = true;
    this.cb.onFailed(msg);
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (!isJsonRpcResponse(msg)) return;
    if (this.initId !== undefined && msg.id === this.initId) {
      if ("error" in msg) {
        this.failImmediately(msg.error.message);
        return;
      }
      const res = msg.result as { capabilities?: { tools?: unknown }; protocolVersion?: unknown } | undefined;
      if (!res || typeof res.capabilities !== "object" || res.capabilities === null) return;
      this.initDone = true;
      this.hasToolsCapability = Boolean(res.capabilities.tools);
      return;
    }
    if (this.toolsListIds.has(msg.id)) {
      this.toolsListIds.delete(msg.id);
      if ("error" in msg) {
        this.failImmediately(msg.error.message);
        return;
      }
      const res = msg.result as { tools?: unknown[]; nextCursor?: string | null } | undefined;
      if (!res || !Array.isArray(res.tools)) {
        this.failImmediately("Invalid MCP tools/list result");
        return;
      }
      this.toolCount += res.tools.length;
      if (!res.nextCursor) this.markConnected(this.toolCount);
    }
  }

  private handleClose(stderr?: string): void {
    if (this.connected) {
      if (!this.closedByClient) this.cb.onDisconnected(withStderr("Connection closed", stderr));
      return;
    }
    if (!this.settled) {
      this.failWith(this.lastError ?? new Error("Connection closed"), stderr, false);
    }
  }

  private markConnected(tools: number): void {
    if (this.settled && !this.connected) return;
    this.connected = true;
    this.settled = true;
    this.cb.onConnected(tools);
  }

  private failWith(err: unknown, stderr: string | undefined, allowHttpGrace: boolean): void {
    if (this.settled) return;
    this.settled = true;
    if (isAuthError(err)) {
      this.cb.onNeedsAuth(this.cb.authMessage);
      return;
    }
    const msg = withStderr(errorMessage(err), stderr);
    const retryDelayMs =
      allowHttpGrace && this.cb.isHttp && isTransientHttpError(err)
        ? HTTP_RETRY_GRACE_MS[this.cb.attemptNum - 1]
        : undefined;
    this.cb.onFailed(msg, retryDelayMs);
  }
}

function withStderr(msg: string, stderr: string | undefined): string {
  const tail = stderr ? sliceTail(stderr.trim(), STDERR_TAIL_CHARS) : "";
  return tail ? `${msg}\n${tail}` : msg;
}

class MonitoredStdioTransport extends StdioTransport {
  constructor(options: ConstructorParameters<typeof StdioTransport>[0], private readonly obs: AttemptObserver) {
    super(options);
    obs.attach(this, () => this.stderr);
  }
  override async start(): Promise<void> {
    try { await super.start(); } catch (e) { this.obs.handleStartError(e, this.stderr); throw e; }
  }
  override async send(message: JsonRpcMessage): Promise<void> {
    this.obs.beforeSend(message);
    try {
      await super.send(message);
      this.obs.afterSend(message);
    } catch (e) {
      this.obs.handleSendError(e, this.stderr);
      throw e;
    }
  }
  override async close(): Promise<void> {
    this.obs.handleBeforeClose(this.stderr);
    await super.close();
  }
}

class MonitoredHttpTransport extends StreamableHttpTransport {
  constructor(options: ConstructorParameters<typeof StreamableHttpTransport>[0], private readonly obs: AttemptObserver) {
    super(options);
    obs.attach(this);
  }
  override async start(): Promise<void> {
    try { await super.start(); } catch (e) { this.obs.handleStartError(e); throw e; }
  }
  override async send(message: JsonRpcMessage, options?: McpTransportSendOptions): Promise<void> {
    this.obs.beforeSend(message);
    try {
      await super.send(message, options);
      this.obs.afterSend(message);
    } catch (e) {
      this.obs.handleSendError(e);
      throw e;
    }
  }
  override async close(): Promise<void> {
    this.obs.handleBeforeClose();
    await super.close();
  }
}
