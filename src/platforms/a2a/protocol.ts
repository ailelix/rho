/** The A2A 0.3 JSON-RPC shapes and HTTP helpers rho's inbound platform speaks. */
import { createHash, timingSafeEqual } from "node:crypto";
import { isRecord } from "../../utils/json.ts";

export const A2A_CARD_PATH = "/.well-known/agent-card.json";
export const A2A_RPC_PATH = "/a2a";
export const A2A_PROTOCOL_VERSION = "0.3.0";

export interface Part {
  kind?: string;
  text?: string;
  data?: unknown;
  file?: { name?: string; bytes?: string; uri?: string; mimeType?: string };
}

export interface Message {
  kind?: string;
  messageId?: string;
  role?: string;
  parts?: Part[];
  contextId?: string;
  taskId?: string;
}

export interface Task {
  kind?: string;
  id?: string;
  contextId?: string;
  status?: { state?: string; message?: Message; timestamp?: string };
  artifacts?: { artifactId?: string; name?: string; parts?: Part[] }[];
  history?: Message[];
}

export const TERMINAL: Record<string, true> = { completed: true, failed: true, canceled: true, rejected: true };

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...headers },
  });
}

export function rpcError(id: unknown, code: number, message: string, status = 200, headers: Record<string, string> = {}): Response {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status, headers);
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function bearerMatches(header: string | null, token: string): boolean {
  if (!header) return false;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  if (!match) return false;
  return timingSafeEqual(digest(match[1]!), digest(token));
}

export function textOfParts(parts: Part[] | undefined): string {
  if (!Array.isArray(parts)) return "";
  return parts
    .filter((p): p is Part & { text: string } => isRecord(p) && p.kind === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n")
    .trim();
}

export function agentMessage(text: string, entry: { task: Task }, newId: () => string): Message {
  return {
    kind: "message",
    messageId: newId(),
    role: "agent",
    parts: [{ kind: "text", text }],
    contextId: entry.task.contextId,
    taskId: entry.task.id,
  };
}

export function snapshot(entry: { task: Task }, historyLength?: number): Task {
  const task = { ...entry.task };
  if (historyLength === 0) delete task.history;
  else if (historyLength !== undefined) task.history = (task.history ?? []).slice(-historyLength);
  return task;
}

export function card(url: URL, name: string, description: string): Record<string, unknown> {
  const endpoint = `${url.origin}${A2A_RPC_PATH}`;
  return {
    protocolVersion: A2A_PROTOCOL_VERSION,
    name,
    description,
    url: endpoint,
    preferredTransport: "JSONRPC",
    additionalInterfaces: [{ url: endpoint, transport: "JSONRPC" }],
    version: A2A_PROTOCOL_VERSION,
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    security: [{ bearer: [] }],
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "rho", name, description, tags: ["agent", "general"] }],
  };
}

export class A2aMethodError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
    this.name = "A2aMethodError";
  }
}
