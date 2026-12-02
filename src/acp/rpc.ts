/**
 * A JSON-RPC 2.0 connection over a child process's stdio, the transport ACP prescribes:
 * one UTF-8 JSON message per line, nothing else on stdout.
 */

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "RpcError";
  }
}

/** The child exited: pending requests fail rather than hang, and later requests fail fast. */
export class RpcExitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RpcExitError";
  }
}

export interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

type Handler = (params: unknown) => unknown | Promise<unknown>;

type RpcProcess = Bun.Subprocess<"pipe", "pipe", "pipe">;

export interface RpcProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Agent → client notifications (`session/update`, …). */
  onNotification?(method: string, params: unknown): void;
  /** Called once, with the exit reason; a crash and a clean close both arrive here. */
  onExit?(reason: string): void;
  /** The child's stderr, one line at a time, for rho's log. */
  onStderr?(line: string): void;
}

export class JsonRpcConnection {
  private proc: RpcProcess | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
  private readonly handlers = new Map<string, Handler>();
  private buffer = "";
  private closed = false;
  private exitReason: string | undefined;

  constructor(private readonly o: RpcProcessOptions) {}

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get exited(): string | undefined {
    return this.exitReason;
  }

  onRequest(method: string, handler: Handler): void {
    this.handlers.set(method, handler);
  }

  start(): void {
    if (this.proc) return;
    this.proc = Bun.spawn({
      cmd: [this.o.command, ...this.o.args],
      cwd: this.o.cwd,
      env: this.o.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    void this.readLines(this.proc.stdout, (line) => this.handleLine(line));
    void this.readLines(this.proc.stderr, (line) => this.o.onStderr?.(line));
    void this.proc.exited.then(
      (code) => this.finish(`ACP agent exited with code ${code ?? "unknown"}`),
      (e) => this.finish(`ACP agent process failed: ${e instanceof Error ? e.message : String(e)}`),
    );
  }

  private finish(reason: string): void {
    this.exitReason = reason;
    for (const { reject } of this.pending.values()) reject(new RpcExitError(reason));
    this.pending.clear();
    this.o.onExit?.(reason);
  }

  private async readLines(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for await (const chunk of stream) {
        this.buffer += decoder.decode(chunk, { stream: true });
        let at: number;
        while ((at = this.buffer.indexOf("\n")) >= 0) {
          const line = this.buffer.slice(0, at).replace(/\r$/, "");
          this.buffer = this.buffer.slice(at + 1);
          if (line.trim()) onLine(line);
        }
      }
    } catch {
      // A killed process's stream errors; its exit reason is reported by exited.
    }
  }

  private handleLine(line: string): void {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      this.o.onStderr?.(`ACP agent wrote non-JSON to stdout: ${line.slice(0, 200)}`);
      return;
    }
    if (msg.method !== undefined) {
      if (msg.id === undefined || msg.id === null) {
        try {
          this.o.onNotification?.(msg.method, msg.params);
        } catch (e) {
          this.o.onStderr?.(`ACP notification ${msg.method} failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        return;
      }
      void this.answer(msg);
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
    else p.resolve(msg.result);
  }

  private async answer(msg: RpcMessage): Promise<void> {
    const id = msg.id as number | string;
    const handler = this.handlers.get(msg.method!);
    if (!handler) {
      this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      return;
    }
    try {
      const result = await handler(msg.params);
      this.send({ jsonrpc: "2.0", id, result: result ?? {} });
    } catch (e) {
      const code = e instanceof RpcError ? e.code : -32603;
      const message = e instanceof Error ? e.message : String(e);
      this.send({ jsonrpc: "2.0", id, error: { code, message } });
    }
  }

  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.exitReason) return Promise.reject(new RpcExitError(this.exitReason));
    if (this.closed) return Promise.reject(new Error("ACP connection is closed"));
    this.start();
    const id = this.nextId++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    this.send({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) });
    return promise;
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || this.exitReason) return;
    this.start();
    this.send({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  private send(message: RpcMessage): void {
    const stdin = this.proc?.stdin;
    if (!stdin) return;
    try {
      stdin.write(`${JSON.stringify(message)}\n`);
      // Bun's FileSink buffers; a failed flush only means the child is gone, which exited reports.
      void Promise.resolve(stdin.flush()).catch(() => {});
    } catch {
      /* the exit reason is reported by exited */
    }
  }

  /** Ends stdin, then kills the child if it has not exited shortly after. */
  async close(graceMs = 300): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const proc = this.proc;
    for (const { reject } of this.pending.values()) reject(new Error("ACP connection closed"));
    this.pending.clear();
    if (!proc) return;
    try {
      await proc.stdin.end();
    } catch { /* already gone */ }
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch { /* already gone */ }
    }, graceMs);
    try {
      await proc.exited;
    } catch {
      /* reported by exited */
    } finally {
      clearTimeout(timer);
    }
  }
}
