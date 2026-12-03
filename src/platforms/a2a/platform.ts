/**
 * The inbound A2A platform: rho as an A2A agent. It has no listener of its own; the WebUI's HTTP server
 * dispatches `/.well-known/agent-card.json` and `/a2a` to it. An A2A contextId is a place, so its session is
 * an ordinary attached session (ADR 0008).
 */
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { A2aPlatformConfig } from "../../config/platforms.ts";
import { peerLabel } from "../../utils/peer.ts";
import { isRecord } from "../../utils/json.ts";
import type { ApprovalView } from "../../approval/view.ts";
import type { Gateway, Outgoing, Place, Platform } from "../../gateway/platform.ts";
import { log as defaultLog, type Logger } from "../../log.ts";
import { sendFileTool } from "../shared/send-file.ts";
import {
  A2A_CARD_PATH, A2A_RPC_PATH, A2aMethodError, TERMINAL, agentMessage, bearerMatches, card, errMsg, json,
  rpcError, snapshot, textOfParts, type Message, type Part, type Task,
} from "./protocol.ts";

const MAX_ATTACH_BYTES = 5 * 1024 * 1024;
const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown", ".json": "application/json",
};
const mimeFor = (path: string) => MIME[extname(path).toLowerCase()] ?? "application/octet-stream";

interface TaskEntry {
  task: Task;
  place: Place;
  cancelled: boolean;
  lastReply?: string;
  done: Promise<void>;
  settle(): void;
  settled: boolean;
}

export interface A2aPlatformOptions {
  workspace: string;
  /** The first reachable home channel, else the WebUI place; approvals are asked there. */
  homeOutgoing(): Promise<Outgoing | undefined>;
  log?: Logger;
  now?(): number;
  newId?(): string;
}

export class A2aPlatform implements Platform {
  readonly name = "a2a";
  private gateway: Gateway | undefined;
  private readonly tasks = new Map<string, TaskEntry>();
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(private readonly cfg: A2aPlatformConfig, private readonly o: A2aPlatformOptions) {
    this.log = o.log ?? defaultLog;
    this.now = o.now ?? Date.now;
    this.newId = o.newId ?? (() => crypto.randomUUID().replaceAll("-", ""));
  }

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
    this.log.info(`A2A endpoint enabled at ${A2A_RPC_PATH} (Bearer token required)`, "a2a");
  }

  async stop(): Promise<void> {
    this.gateway = undefined;
    for (const entry of this.tasks.values()) {
      if (!entry.cancelled && !TERMINAL[entry.task.status?.state ?? ""]) this.fail(entry, "rho shut down");
    }
    this.tasks.clear();
  }

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(this.o.workspace, out)];
  }

  /** A resumed A2A run has no HTTP task left to complete; its approval still reaches the owner. */
  outgoing(place: string): Outgoing | undefined {
    if (!place.startsWith("a2a:")) return undefined;
    return {
      reply: async (text) => { this.log.debug(`A2A ${place}: reply after a restart: ${text.slice(0, 200)}`, "a2a"); },
      notice: async () => {},
      typing: async () => {},
      progress: async () => {},
      detail: async () => {},
      finishProgress: async () => {},
      ack: async () => {},
      attach: async () => {},
      approval: (view) => this.forwardApproval(view),
      canAskSecret: () => false,
    };
  }

  async handle(req: Request, url: URL): Promise<Response | undefined> {
    if (url.pathname === A2A_CARD_PATH && (req.method === "GET" || req.method === "HEAD")) {
      return json(card(url, this.cfg.name, this.cfg.description));
    }
    if (url.pathname !== A2A_RPC_PATH) return undefined;
    if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, { allow: "POST" });
    if (!this.cfg.token || !bearerMatches(req.headers.get("authorization"), this.cfg.token)) {
      return rpcError(null, -32000, "Unauthorized", 401, { "www-authenticate": "Bearer" });
    }
    if (!this.gateway) return rpcError(null, -32003, "A2A platform is not running");
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return rpcError(null, -32700, "Invalid JSON payload");
    }
    if (!isRecord(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
      return rpcError(isRecord(body) ? body.id : null, -32600, "Invalid Request");
    }
    return this.call(body.id, body.method, body.params);
  }

  private async call(id: unknown, method: string, params: unknown): Promise<Response> {
    try {
      switch (method) {
        case "message/send":
          return json({ jsonrpc: "2.0", id, result: await this.send(params) });
        case "tasks/get":
          return json({ jsonrpc: "2.0", id, result: this.getTask(params) });
        case "tasks/cancel":
          return json({ jsonrpc: "2.0", id, result: await this.cancelTask(params) });
        case "message/stream":
        case "tasks/resubscribe":
          return rpcError(id, -32004, "Streaming is not supported");
        default:
          return rpcError(id, -32601, `Method not found: ${method}`);
      }
    } catch (e) {
      const known = e instanceof A2aMethodError ? e : undefined;
      return rpcError(id, known?.code ?? -32603, errMsg(e));
    }
  }

  private async send(params: unknown): Promise<Task> {
    const gateway = this.gateway;
    if (!gateway) throw new A2aMethodError(-32003, "A2A platform is not running");
    if (!isRecord(params) || !isRecord(params.message)) throw new A2aMethodError(-32602, "params.message is required");
    const message = params.message as Message & Record<string, unknown>;
    const text = textOfParts(message.parts);
    if (!text) throw new A2aMethodError(-32602, "message.parts must contain text");
    const configuration = isRecord(params.configuration) ? params.configuration : {};

    if (typeof message.taskId === "string") {
      const existing = this.tasks.get(message.taskId);
      if (!existing) throw new A2aMethodError(-32001, `Task not found: ${message.taskId}`);
      if (TERMINAL[existing.task.status?.state ?? ""]) {
        throw new A2aMethodError(-32001, `Task ${message.taskId} is in a terminal state`);
      }
    }

    const contextId = typeof message.contextId === "string" && message.contextId ? message.contextId : this.newId();
    const place: Place = { platform: "a2a", key: contextId, title: `A2A ${peerLabel(contextId).slice(0, 12)}` };
    const taskId = this.newId();
    const { promise, resolve } = Promise.withResolvers<void>();
    const entry: TaskEntry = {
      task: {
        kind: "task",
        id: taskId,
        contextId,
        status: { state: "submitted", timestamp: new Date(this.now()).toISOString() },
        history: [{
          kind: "message",
          messageId: typeof message.messageId === "string" ? message.messageId : this.newId(),
          role: "user",
          parts: [{ kind: "text", text }],
          contextId,
          taskId,
        }],
      },
      place,
      cancelled: false,
      done: promise,
      settle: resolve,
      settled: false,
    };
    this.tasks.set(taskId, entry);
    this.log.info(`A2A task ${taskId} started (context ${contextId})`, "a2a");

    const out = this.taskOutgoing(entry);
    // Dispatch once. A command can take a while, so a non-blocking send must not wait for it to finish.
    const dispatched = gateway.message(place, out, text).catch((e) => this.fail(entry, errMsg(e)));
    if (configuration.blocking === true) {
      await dispatched;
      await entry.done;
    } else {
      void dispatched;
    }
    return snapshot(entry, typeof configuration.historyLength === "number" ? configuration.historyLength : undefined);
  }

  private taskOutgoing(entry: TaskEntry): Outgoing {
    return {
      reply: async (text) => {
        entry.lastReply = text;
        this.complete(entry, text);
      },
      notice: async (text) => { this.working(entry, text); },
      typing: async () => {},
      progress: async (line) => { this.working(entry, line); },
      detail: async (line) => { this.working(entry, line); },
      finishProgress: async (ok) => {
        // An error reply arrives through reply() first; this turns that completed task into a failed one.
        if (!ok) this.fail(entry, entry.lastReply ?? "the run failed");
      },
      ack: async (kind) => {
        if (TERMINAL[entry.task.status?.state ?? ""] || entry.cancelled) return;
        entry.task.status = { state: kind === "queued" ? "submitted" : "working", timestamp: new Date(this.now()).toISOString() };
      },
      attach: async (path, caption) => { await this.attach(entry, path, caption); },
      approval: (view) => this.forwardApproval(view),
      canAskSecret: () => false,
    };
  }

  private working(entry: TaskEntry, text: string): void {
    if (entry.cancelled || TERMINAL[entry.task.status?.state ?? ""]) return;
    entry.task.status = {
      state: "working",
      timestamp: new Date(this.now()).toISOString(),
      message: agentMessage(text, entry, this.newId),
    };
  }

  private complete(entry: TaskEntry, text: string): void {
    if (entry.cancelled || TERMINAL[entry.task.status?.state ?? ""]) return;
    const message = agentMessage(text, entry, this.newId);
    entry.task.status = { state: "completed", timestamp: new Date(this.now()).toISOString(), message };
    entry.task.history = [...(entry.task.history ?? []), message];
    this.settle(entry);
    this.log.info(`A2A task ${entry.task.id} completed`, "a2a");
  }

  private fail(entry: TaskEntry, reason: string): void {
    if (entry.cancelled) return;
    const state = entry.task.status?.state;
    if (state === "failed" || state === "canceled") return;
    const message = agentMessage(`rho failed: ${reason}`, entry, this.newId);
    entry.task.status = { state: "failed", timestamp: new Date(this.now()).toISOString(), message };
    entry.task.history = [...(entry.task.history ?? []), message];
    this.settle(entry);
    this.log.warn(`A2A task ${entry.task.id} failed: ${reason}`, "a2a");
  }

  private settle(entry: TaskEntry): void {
    if (entry.settled) return;
    entry.settled = true;
    entry.settle();
  }

  private async attach(entry: TaskEntry, path: string, caption?: string): Promise<void> {
    let part: Part;
    try {
      const st = await stat(path);
      if (st.size > MAX_ATTACH_BYTES) {
        part = { kind: "text", text: `[file not attached: ${basename(path)} is larger than 5 MiB]` };
      } else {
        const bytes = (await readFile(path)).toString("base64");
        part = { kind: "file", file: { bytes, name: basename(path), mimeType: mimeFor(path) } };
      }
    } catch (e) {
      part = { kind: "text", text: `[file not attached: ${errMsg(e)}]` };
    }
    const parts: Part[] = [part];
    if (caption) parts.push({ kind: "text", text: caption });
    const artifact = {
      artifactId: `${entry.task.id}-file-${(entry.task.artifacts?.length ?? 0) + 1}`,
      name: basename(path),
      parts,
    };
    entry.task.artifacts = [...(entry.task.artifacts ?? []), artifact];
  }

  private async forwardApproval(view: ApprovalView) {
    const home = await this.o.homeOutgoing();
    if (!home) throw new Error("no home channel or WebUI is available to ask the owner");
    const peer = view.peerRequest;
    const reasons = peer
      ? [...view.reasons, `the A2A peer's request:\n${peer.text.split("\n").map((line) => `> ${line}`).join("\n")}`]
      : view.reasons;
    return home.approval({ ...view, reasons });
  }

  private getTask(params: unknown): Task {
    if (!isRecord(params) || typeof params.id !== "string") throw new A2aMethodError(-32602, "params.id is required");
    const entry = this.tasks.get(params.id);
    if (!entry) throw new A2aMethodError(-32001, `Task not found: ${params.id}`);
    return snapshot(entry, typeof params.historyLength === "number" ? params.historyLength : undefined);
  }

  private async cancelTask(params: unknown): Promise<Task> {
    if (!isRecord(params) || typeof params.id !== "string") throw new A2aMethodError(-32602, "params.id is required");
    const entry = this.tasks.get(params.id);
    if (!entry) throw new A2aMethodError(-32001, `Task not found: ${params.id}`);
    if (TERMINAL[entry.task.status?.state ?? ""]) return snapshot(entry);
    entry.cancelled = true;
    try {
      await this.gateway?.stop?.(entry.place);
    } catch (e) {
      this.log.warn(`A2A cancel of ${entry.place.key} failed: ${errMsg(e)}`, "a2a");
    }
    const message = agentMessage("Cancelled.", entry, this.newId);
    entry.task.status = { state: "canceled", timestamp: new Date(this.now()).toISOString(), message };
    entry.task.history = [...(entry.task.history ?? []), message];
    this.settle(entry);
    return snapshot(entry);
  }
}

