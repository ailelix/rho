/**
 * A2A client: fetch an Agent Card, send a message, and poll the task until it reaches a terminal state.
 * The JSON-RPC binding uses the 0.3 method names (`message/send`, `tasks/get`, `tasks/cancel`).
 */
import type { A2aAgentConfig } from "../config/load.ts";
import type { ToolCall } from "../approval/call.ts";
import type { CheckResult } from "../approval/service.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { isRecord } from "../utils/json.ts";

export interface A2aAgentCard {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  capabilities?: { streaming?: boolean; pushNotifications?: boolean };
}

export interface A2aSendResult {
  text: string;
  contextId?: string;
  state?: string;
  failed: boolean;
}

export interface A2aClientOptions {
  name: string;
  config: A2aAgentConfig;
  check(call: ToolCall, o?: { signal?: AbortSignal }): Promise<CheckResult>;
  /** Total time to keep polling a task; 120 s by default. */
  timeoutMs?: number;
  /** Poll interval; 1 s by default. */
  pollMs?: number;
  log?: Logger;
}

interface Part {
  kind?: string;
  text?: string;
  data?: unknown;
  file?: { name?: string; uri?: string; mimeType?: string };
}

interface Message {
  kind?: string;
  messageId?: string;
  role?: string;
  parts?: Part[];
  contextId?: string;
  taskId?: string;
}

interface Task {
  kind?: string;
  id?: string;
  contextId?: string;
  status?: { state?: string; message?: Message };
  artifacts?: { name?: string; parts?: Part[] }[];
  history?: Message[];
}

const TERMINAL: Record<string, true> = { completed: true, failed: true, canceled: true, rejected: true };
const INTERRUPTED: Record<string, true> = { "input-required": true, "auth-required": true };
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class A2aRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "A2aRpcError";
  }
}

function textOfParts(parts: Part[] | undefined): string {
  if (!Array.isArray(parts)) return "";
  const out: string[] = [];
  for (const part of parts) {
    if (!isRecord(part)) continue;
    if (part.kind === "text" && typeof part.text === "string") out.push(part.text);
    else if (part.kind === "data") out.push("```json\n" + JSON.stringify(part.data, null, 2) + "\n```");
    else if (part.kind === "file" && isRecord(part.file)) {
      const name = typeof part.file.name === "string" ? part.file.name : typeof part.file.uri === "string" ? part.file.uri : "attachment";
      out.push(`[file: ${name}]`);
    }
  }
  return out.filter(Boolean).join("\n").trim();
}

function taskText(task: Task): string {
  const pieces: string[] = [];
  const statusText = textOfParts(task.status?.message?.parts);
  if (statusText) pieces.push(statusText);
  for (const artifact of task.artifacts ?? []) {
    const text = textOfParts(artifact.parts);
    if (!text || pieces.includes(text)) continue;
    pieces.push(artifact.name ? `Artifact ${artifact.name}:\n${text}` : text);
  }
  if (pieces.length === 0) {
    const last = [...(task.history ?? [])].reverse().find((m) => m.role === "agent");
    const text = textOfParts(last?.parts);
    if (text) pieces.push(text);
  }
  return pieces.join("\n\n").trim();
}

function cardUrlOf(url: string): string {
  if (url.includes("/.well-known/agent-card.json") || /\.json(?:[?#].*)?$/.test(url)) return url;
  return `${url.replace(/\/+$/, "")}/.well-known/agent-card.json`;
}

function endpointOf(card: A2aAgentCard, configUrl: string): string {
  if (typeof card.url === "string" && card.url) return card.url;
  return configUrl.includes("/.well-known/agent-card.json")
    ? configUrl.replace(/\/\.well-known\/agent-card\.json.*$/, "")
    : configUrl.replace(/\/+$/, "");
}

export class A2aClient {
  private cardCache: A2aAgentCard | undefined;
  private nextId = 1;
  private readonly log: Logger;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly o: A2aClientOptions, fetchImpl: typeof fetch = fetch) {
    this.log = o.log ?? defaultLog;
    this.fetchImpl = fetchImpl;
  }

  private headers(): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json",
      ...(this.o.config.token ? { authorization: `Bearer ${this.o.config.token}` } : {}),
    };
  }

  /** The Agent Card, fetched once per client. A base URL resolves to its well-known path. */
  async card(): Promise<A2aAgentCard> {
    if (this.cardCache) return this.cardCache;
    const url = cardUrlOf(this.o.config.url);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { headers: this.headers() });
    } catch (e) {
      throw new Error(`A2A agent ${this.o.name}: could not fetch its Agent Card from ${url}: ${errMsg(e)}`);
    }
    if (!res.ok) throw new Error(`A2A agent ${this.o.name}: Agent Card request failed with HTTP ${res.status}`);
    let data: unknown;
    try {
      data = await res.json();
    } catch (e) {
      throw new Error(`A2A agent ${this.o.name}: Agent Card is not JSON: ${errMsg(e)}`);
    }
    if (!isRecord(data)) throw new Error(`A2A agent ${this.o.name}: Agent Card is not a JSON object`);
    this.cardCache = data as A2aAgentCard;
    return this.cardCache;
  }

  /** One `message/send`, then polling when the agent answers with a task. */
  async send(message: string, contextId?: string, signal?: AbortSignal): Promise<A2aSendResult> {
    if (signal?.aborted) throw new Error("Stopped.");
    const decision = await this.o.check(
      { tool: "a2a_send", input: { agent: this.o.name, url: this.o.config.url, message } },
      signal ? { signal } : {},
    );
    if (!decision.allow) throw new Error(decision.why);

    const card = await this.card();
    const endpoint = endpointOf(card, this.o.config.url);
    const outgoing: Message = {
      kind: "message",
      messageId: crypto.randomUUID().replaceAll("-", ""),
      role: "user",
      parts: [{ kind: "text", text: message }],
      ...(contextId ? { contextId } : {}),
    };
    const raw = await this.rpc(endpoint, "message/send", {
      message: outgoing,
      configuration: { blocking: false, acceptedOutputModes: ["text/plain"] },
    }, signal);

    const direct = raw as Message;
    if (direct.kind === "message" || (Array.isArray(direct.parts) && !("status" in (raw as Record<string, unknown>)))) {
      return {
        text: textOfParts(direct.parts),
        ...(direct.contextId ?? contextId ? { contextId: direct.contextId ?? contextId } : {}),
        failed: false,
      };
    }

    const task = raw as Task;
    if (!task?.id) throw new Error(`A2A agent ${this.o.name}: message/send returned neither a message nor a task`);
    let current = task;
    const pollMs = this.o.pollMs ?? 1000;
    const deadline = Date.now() + (this.o.timeoutMs ?? 120_000);
    for (;;) {
      const state = current.status?.state ?? "submitted";
      if (TERMINAL[state] || INTERRUPTED[state]) break;
      if (signal?.aborted) {
        await this.cancel(endpoint, current.id!);
        throw new Error("Stopped.");
      }
      if (Date.now() >= deadline) {
        await this.cancel(endpoint, current.id!);
        throw new Error(`A2A agent ${this.o.name}: task ${current.id} did not finish in time`);
      }
      await sleep(pollMs);
      current = await this.rpc(endpoint, "tasks/get", { id: current.id, historyLength: 20 }, signal) as Task;
      if (!current?.id) throw new Error(`A2A agent ${this.o.name}: tasks/get returned no task`);
    }
    const state = current.status?.state ?? "unknown";
    return {
      text: taskText(current) || `A2A task ${state} without text.`,
      ...(current.contextId ?? contextId ? { contextId: current.contextId ?? contextId } : {}),
      state,
      failed: state === "failed" || state === "canceled" || state === "rejected",
    };
  }

  private async cancel(endpoint: string, id: string): Promise<void> {
    try {
      await this.rpc(endpoint, "tasks/cancel", { id });
    } catch (e) {
      this.log.warn(`A2A ${this.o.name}: cancel of ${id} failed: ${errMsg(e)}`, "a2a");
    }
  }

  private async rpc(endpoint: string, method: string, params: unknown, signal?: AbortSignal): Promise<unknown> {
    const body = { jsonrpc: "2.0", id: this.nextId++, method, params };
    let res: Response;
    try {
      res = await this.fetchImpl(endpoint, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (e) {
      if (signal?.aborted) throw new Error("Stopped.");
      throw new Error(`A2A agent ${this.o.name}: ${method} failed: ${errMsg(e)}`);
    }
    let data: unknown;
    try {
      data = await res.json();
    } catch (e) {
      throw new Error(`A2A agent ${this.o.name}: ${method} returned no JSON (HTTP ${res.status}): ${errMsg(e)}`);
    }
    if (!isRecord(data)) throw new Error(`A2A agent ${this.o.name}: ${method} returned a non-object`);
    const error = data.error;
    if (isRecord(error)) {
      throw new A2aRpcError(
        typeof error.code === "number" ? error.code : -32603,
        typeof error.message === "string" ? error.message : `${method} failed`,
        error.data,
      );
    }
    if (!res.ok) throw new Error(`A2A agent ${this.o.name}: ${method} failed with HTTP ${res.status}`);
    return data.result;
  }
}
