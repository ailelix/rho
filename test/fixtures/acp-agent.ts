/**
 * A tiny ACP agent for tests. It speaks JSON-RPC over stdio and runs one of the scenarios named by ACP_SCENARIO:
 * echo (default), permission, fs, hang, steer, crash, terminal.
 */

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const scenario = process.env.ACP_SCENARIO ?? "echo";
const sessionId = "sess_test";
let nextId = 1000;
const pending = new Map<number, { resolve(v: unknown): void; reject(e: Error): void }>();
let promptId: number | null = null;
let promptCount = 0;
let sessionCwd = "";

function send(message: unknown): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function respond(id: number | string, result: unknown): void {
  send({ jsonrpc: "2.0", id, result });
}

function fail(id: number | string, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
}

function update(update: unknown): void {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function chunk(text: string): void {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function callClient(method: string, params: unknown): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const id = nextId++;
  pending.set(id, { resolve, reject });
  send({ jsonrpc: "2.0", id, method, params });
  return promise;
}

function finish(stopReason = "end_turn"): void {
  if (promptId !== null) respond(promptId, { stopReason });
  promptId = null;
}

async function permission(): Promise<void> {
  const id = nextId++;
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  pending.set(id, { resolve, reject });
  send({
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId,
      toolCall: { toolCallId: "call_1", title: "Run tests", kind: "execute", rawInput: { command: "npm test" } },
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
    },
  });
  const result = await promise as { outcome?: { outcome?: string; optionId?: string } };
  const outcome = result.outcome;
  chunk(`permission:${outcome?.outcome === "selected" ? outcome.optionId : outcome?.outcome}`);
  finish();
}

async function filesystem(): Promise<void> {
  const readPath = process.env.ACP_TEST_READ;
  const writePath = process.env.ACP_TEST_WRITE;
  if (readPath) {
    try {
      const result = await callClient("fs/read_text_file", { sessionId, path: readPath }) as { content?: string };
      chunk(`read:${result.content ?? ""}`);
    } catch (e) {
      chunk(`read-error:${errMsg(e)}`);
    }
  }
  if (writePath) {
    try {
      await callClient("fs/write_text_file", { sessionId, path: writePath, content: "written by acp" });
      chunk("write:ok");
    } catch (e) {
      chunk(`write-error:${errMsg(e)}`);
    }
  }
  finish();
}

async function terminal(): Promise<void> {
  try {
    const raw = process.env.ACP_TERMINAL_PARAMS;
    const params = raw ? JSON.parse(raw) as Record<string, unknown> : {
      command: process.env.ACP_TERMINAL_COMMAND ?? "printf",
      args: ["terminal-output"],
      cwd: process.cwd(),
    };
    const created = await callClient("terminal/create", { sessionId, ...params }) as { terminalId: string };
    const done = await callClient("terminal/wait_for_exit", { sessionId, terminalId: created.terminalId }) as { exitCode: number | null };
    const output = await callClient("terminal/output", { sessionId, terminalId: created.terminalId }) as { output: string };
    await callClient("terminal/release", { sessionId, terminalId: created.terminalId });
    chunk(`terminal:${done.exitCode}:${output.output}`);
  } catch (e) {
    chunk(`terminal-error:${errMsg(e)}`);
  }
  finish();
}

async function prompt(params: { prompt?: { type: string; text?: string }[] }): Promise<void> {
  promptCount++;
  const text = params.prompt?.filter((p) => p.type === "text").map((p) => p.text ?? "").join("") ?? "";
  if (scenario === "crash") {
    process.exit(3);
  }
  if (scenario === "permission") return permission();
  if (scenario === "fs") return filesystem();
  if (scenario === "terminal") return terminal();
  if (scenario === "cwd") { chunk(`cwd:${sessionCwd}`); finish(); return; }
  if (scenario === "hang") {
    update({ sessionUpdate: "tool_call", toolCallId: "call_wait", title: "Waiting", kind: "think", status: "in_progress" });
    chunk("waiting");
    return;
  }
  if (scenario === "steer") {
    if (promptCount === 1) {
      update({ sessionUpdate: "tool_call", toolCallId: "call_wait", title: "Waiting", kind: "think", status: "in_progress" });
      chunk("first");
      return;
    }
    chunk(`second:${text}`);
    finish();
    return;
  }
  if (scenario === "tools") {
    update({ sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read", status: "pending", locations: [{ path: "README.md" }] });
    update({ sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit", kind: "edit", status: "pending", rawInput: { path: "src/a.ts" } });
    update({ sessionUpdate: "tool_call", toolCallId: "t3", title: "Search", kind: "search", status: "pending", rawInput: { query: "TODO" } });
    update({ sessionUpdate: "tool_call", toolCallId: "t4", title: "Run", kind: "execute", status: "pending", rawInput: { command: "npm test" } });
    update({ sessionUpdate: "tool_call", toolCallId: "t5", title: "Fetch", kind: "fetch", status: "pending", rawInput: { url: "https://example.com" } });
    update({ sessionUpdate: "tool_call", toolCallId: "t6", title: "Think", kind: "think", status: "pending" });
    chunk("tools");
    finish();
    return;
  }
  update({ sessionUpdate: "tool_call", toolCallId: "call_1", title: "Reading a file", kind: "read", status: "pending" });
  update({
    sessionUpdate: "plan",
    entries: [{ content: "Read the file", status: "in_progress", priority: "high" }],
  });
  chunk("hello");
  chunk(" world");
  update({ sessionUpdate: "tool_call_update", toolCallId: "call_1", status: "completed", title: "Reading a file" });
  finish();
}

function handle(message: Record<string, unknown>): void {
  if (message.method === "session/cancel") {
    if (promptId !== null) {
      const id = promptId;
      promptId = null;
      respond(id, { stopReason: "cancelled" });
    }
    return;
  }
  if (message.method === "initialize") {
    respond(message.id as number, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: true } },
      agentInfo: { name: "fake-acp-agent", version: "1.0.0" },
    });
    return;
  }
  if (message.method === "session/new") {
    const params = message.params as { cwd?: string } | undefined;
    sessionCwd = params?.cwd ?? "";
    respond(message.id as number, { sessionId });
    return;
  }
  if (message.method === "session/prompt") {
    promptId = message.id as number;
    void prompt(message.params as { prompt?: { type: string; text?: string }[] });
    return;
  }
  if (message.id !== undefined && message.method === undefined) {
    const p = pending.get(message.id as number);
    if (!p) return;
    pending.delete(message.id as number);
    if (message.error) {
      const error = message.error;
      p.reject(new Error(error && typeof error === "object" && "message" in error ? String(error.message) : "agent call failed"));
    }
    else p.resolve(message.result);
    return;
  }
  if (message.id !== undefined) fail(message.id as number, `unknown method ${String(message.method)}`);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (data: string) => {
  buffer += data;
  let at: number;
  while ((at = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, at).trim();
    buffer = buffer.slice(at + 1);
    if (!line) continue;
    try {
      handle(JSON.parse(line) as Record<string, unknown>);
    } catch (e) {
      process.stderr.write(`bad line: ${errMsg(e)}\n`);
    }
  }
});
process.stdin.on("end", () => process.exit(0));
