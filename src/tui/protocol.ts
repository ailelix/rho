/**
 * The `rho tui` line protocol: newline-delimited JSON, one frame per line, both directions.
 * Parsing is total and strict — an unknown type, a wrong field type or an oversized line is an error,
 * never a coercion — because the other end of a socket is untrusted input.
 */
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ApprovalChoice, ApprovalView } from "../approval/view.ts";
import type { CommandInfo, StatusView } from "../gateway/platform.ts";
import type { HistoryEntry } from "../gateway/history.ts";

/** What the renderer drives: send what the owner typed, answer a prompt, and stop. */
export interface TuiView {
  send(text: string, images?: ImageContent[]): void;
  answer(id: string, choice: ApprovalChoice): void;
  /** Answers a secret ask (null = left empty); the value never enters the model's context. */
  answerSecret(id: string, value: string | null): void;
  quit(): void;
  /** The gateway's commands, for the editor's autocomplete; over the socket they arrive with the hello, so read it when used. */
  readonly commands: CommandInfo[];
  /**
   * Receives every frame from now on. The renderer draws `frames` already received and then subscribes:
   * without this, everything after the mount (replies, approvals, progress) never reaches the screen.
   */
  subscribe(fn: (f: ServerFrame) => void): void;
  /** Completions for the command line being typed; `value` is the full argument text the command would receive. */
  complete(text: string): Promise<{ value: string; label: string }[]>;
}

export const PROTOCOL_VERSION = 6;
/** A line longer than this is refused before it is parsed. */
export const MAX_LINE = 1024 * 1024;

export type ClientFrame =
  | { t: "hello"; v: number }
  | { t: "message"; text: string; images?: { mime: string; data: string }[] }
  | { t: "approval"; id: string; choice: ApprovalChoice }
  | { t: "complete"; id: string; text: string }
  | { t: "secret"; id: string; value: string | null }
  | { t: "bye" };

export type ServerFrame =
  | { t: "hello"; v: number; ok: true; commands: CommandInfo[] }
  | { t: "refused"; why: string }
  | { t: "reply"; text: string }
  | { t: "progress"; line: string }
  | { t: "detail"; line: string }
  | { t: "finishProgress"; ok: boolean }
  | { t: "ack"; kind: "steered" | "queued" }
  | { t: "approval"; view: ApprovalView }
  | { t: "settle"; id: string; outcome: string }
  | { t: "status"; view: StatusView }
  | { t: "history"; entries: HistoryEntry[]; append?: boolean }
  | { t: "completions"; id: string; items: { value: string; label: string }[] }
  | { t: "attach"; path: string; caption?: string }
  | { t: "secret"; id: string; name: string; timeoutMs?: number };

export interface FrameError { error: string }

const CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";
const bool = (v: unknown): v is boolean => typeof v === "boolean";
const err = (m: string): FrameError => ({ error: m });

function isChoice(v: unknown): v is ApprovalChoice {
  return typeof v === "string" && (CHOICES as readonly string[]).includes(v);
}

/** An image is only checked for shape; its size is the server's business. */
function isImages(v: unknown): v is { mime: string; data: string }[] {
  return Array.isArray(v) && v.every((i) => isObject(i) && str(i.mime) && str(i.data));
}

/** The prompt view as it crosses the socket: the same fields the gateway uses, all checked. */
function isView(v: unknown): v is ApprovalView {
  if (!isObject(v)) return false;
  if (!str(v.id) || !str(v.tool) || !str(v.detail)) return false;
  if (v.fullDetail !== undefined && !str(v.fullDetail)) return false;
  if (!Array.isArray(v.reasons) || !v.reasons.every(str)) return false;
  if (!Array.isArray(v.alwaysRules) || !v.alwaysRules.every(str)) return false;
  if (!Array.isArray(v.choices) || !v.choices.every(isChoice)) return false;
  if (v.escalated !== undefined && !str(v.escalated)) return false;
  return isSession(v.session) && bool(v.attached);
}

const isSession = (v: unknown): v is { short: string; title: string } => isObject(v) && str(v.short) && str(v.title);
const count = (v: unknown): v is number | null => v === null || (typeof v === "number" && Number.isInteger(v) && v >= 0);
const isStep = (v: unknown): v is { text: string; status: string } => isObject(v) && str(v.text) && str(v.status);
const GOAL_STATUSES = new Set(["active", "paused", "blocked", "budget"]);
const isGoal = (v: unknown): v is StatusView["goal"] =>
  isObject(v)
  && typeof v.round === "number" && Number.isInteger(v.round) && v.round >= 0
  && typeof v.maxRounds === "number" && Number.isInteger(v.maxRounds) && v.maxRounds >= 0
  && str(v.status) && GOAL_STATUSES.has(v.status)
  && (v.text === undefined || str(v.text));

/** The status line's view as it crosses the socket. */
function isStatus(v: unknown): v is StatusView {
  if (!isObject(v) || !str(v.model)) return false;
  if (v.session !== undefined && !isSession(v.session)) return false;
  if (v.plan !== undefined && !(Array.isArray(v.plan) && v.plan.every(isStep))) return false;
  if (v.goal !== undefined && !isGoal(v.goal)) return false;
  if (v.running !== undefined && !bool(v.running)) return false;
  if (v.subagents !== undefined && (typeof v.subagents !== "number" || !Number.isInteger(v.subagents) || v.subagents < 0)) return false;
  if (v.acpSubagents !== undefined && (typeof v.acpSubagents !== "number" || !Number.isInteger(v.acpSubagents) || v.acpSubagents < 0)) return false;
  return count(v.contextTokens) && count(v.contextWindow);
}

function parseHistoryEntry(v: unknown): HistoryEntry | undefined {
  if (!isObject(v) || !str(v.kind)) return undefined;
  switch (v.kind) {
    case "compacted": return { kind: "compacted" };
    case "event":
      if (v.event === "resumed" || v.event === "revised" || v.event === "goal_start" || v.event === "learn") return { kind: "event", event: v.event };
      if (v.event === "goal_continue" && typeof v.round === "number" && Number.isInteger(v.round) && v.round >= 1) {
        return { kind: "event", event: "goal_continue", round: v.round };
      }
      if (v.event === "subagent" && str(v.subagent) && bool(v.ok)) return { kind: "event", event: "subagent", subagent: v.subagent, ok: v.ok };
      return undefined;
    case "you":
      if (!str(v.text) || (v.steer !== undefined && !bool(v.steer))) return undefined;
      return v.steer === undefined ? { kind: "you", text: v.text } : { kind: "you", text: v.text, steer: v.steer };
    case "tool": return str(v.line) ? { kind: "tool", line: v.line } : undefined;
    case "rho": return str(v.text) ? { kind: "rho", text: v.text } : undefined;
    default: return undefined;
  }
}

const decode = (line: string): unknown | FrameError => {
  if (line.length > MAX_LINE) return err(`line too long: ${line.length} > ${MAX_LINE}`);
  try {
    return JSON.parse(line);
  } catch (e) {
    return err(`not JSON: ${(e as Error).message}`);
  }
};

export function parseClientFrame(line: string): ClientFrame | FrameError {
  const doc = decode(line);
  if (isFrameError(doc)) return doc;
  if (!isObject(doc)) return err("not an object");
  switch (doc.t) {
    case "hello":
      return typeof doc.v === "number" && Number.isInteger(doc.v) ? { t: "hello", v: doc.v } : err("hello.v must be an integer");
    case "message":
      if (!str(doc.text)) return err("message.text must be a string");
      if (doc.images !== undefined && !isImages(doc.images)) return err("message.images must be [{mime,data}]");
      return doc.images === undefined ? { t: "message", text: doc.text } : { t: "message", text: doc.text, images: doc.images };
    case "approval":
      if (!str(doc.id)) return err("approval.id must be a string");
      if (!isChoice(doc.choice)) return err(`approval.choice must be one of ${CHOICES.join(", ")}`);
      return { t: "approval", id: doc.id, choice: doc.choice };
    case "complete":
      return str(doc.id) && str(doc.text) ? { t: "complete", id: doc.id, text: doc.text } : err("complete needs an id and a text");
    case "secret":
      if (!str(doc.id)) return err("secret.id must be a string");
      if (doc.value !== null && !str(doc.value)) return err("secret.value must be a string or null");
      return { t: "secret", id: doc.id, value: doc.value };
    case "bye":
      return { t: "bye" };
    default:
      return err(`unknown frame type ${JSON.stringify(doc.t)}`);
  }
}

export function parseServerFrame(line: string): ServerFrame | FrameError {
  const doc = decode(line);
  if (isFrameError(doc)) return doc;
  if (!isObject(doc)) return err("not an object");
  switch (doc.t) {
    case "hello":
      if (!(doc.ok === true && typeof doc.v === "number")) return err("hello must be {v, ok: true, commands}");
      if (!Array.isArray(doc.commands) || !doc.commands.every((c) => isObject(c) && str(c.name) && str(c.description) && str(c.usage))) {
        return err("hello.commands must be [{name,description,usage}]");
      }
      return { t: "hello", v: doc.v, ok: true, commands: doc.commands.map((c) => ({ name: c.name as string, description: c.description as string, usage: c.usage as string })) };
    case "refused":
      return str(doc.why) ? { t: "refused", why: doc.why } : err("refused.why must be a string");
    case "reply":
      return str(doc.text) ? { t: "reply", text: doc.text } : err("reply.text must be a string");
    case "progress":
      return str(doc.line) ? { t: "progress", line: doc.line } : err("progress.line must be a string");
    case "detail":
      return str(doc.line) ? { t: "detail", line: doc.line } : err("detail.line must be a string");
    case "finishProgress":
      return bool(doc.ok) ? { t: "finishProgress", ok: doc.ok } : err("finishProgress.ok must be a boolean");
    case "ack":
      return doc.kind === "steered" || doc.kind === "queued" ? { t: "ack", kind: doc.kind } : err('ack.kind must be "steered" or "queued"');
    case "approval":
      return isView(doc.view) ? { t: "approval", view: doc.view } : err("approval.view is not a valid prompt");
    case "settle":
      return str(doc.id) && str(doc.outcome) ? { t: "settle", id: doc.id, outcome: doc.outcome } : err("settle needs an id and an outcome");
    case "status":
      return isStatus(doc.view) ? { t: "status", view: doc.view } : err("status.view is not a valid status");
    case "history": {
      if (!Array.isArray(doc.entries)) return err("history.entries is not valid");
      if (doc.append !== undefined && !bool(doc.append)) return err("history.append must be a boolean");
      const entries: HistoryEntry[] = [];
      for (const item of doc.entries) {
        const parsed = parseHistoryEntry(item);
        if (!parsed) return err("history.entries is not valid");
        entries.push(parsed);
      }
      return doc.append === undefined ? { t: "history", entries } : { t: "history", entries, append: doc.append };
    }
    case "completions":
      if (!str(doc.id)) return err("completions.id must be a string");
      if (!Array.isArray(doc.items) || !doc.items.every((i) => isObject(i) && str(i.value) && str(i.label))) {
        return err("completions.items must be [{value,label}]");
      }
      return { t: "completions", id: doc.id, items: doc.items.map((i) => ({ value: i.value as string, label: i.label as string })) };
    case "attach":
      if (!str(doc.path)) return err("attach.path must be a string");
      if (doc.caption !== undefined && !str(doc.caption)) return err("attach.caption must be a string");
      return doc.caption === undefined ? { t: "attach", path: doc.path } : { t: "attach", path: doc.path, caption: doc.caption };
    case "secret":
      if (!str(doc.id) || !str(doc.name)) return err("secret needs an id and a name");
      if (doc.timeoutMs !== undefined && (typeof doc.timeoutMs !== "number" || !Number.isFinite(doc.timeoutMs) || doc.timeoutMs <= 0)) return err("secret.timeoutMs must be a positive number");
      return doc.timeoutMs === undefined ? { t: "secret", id: doc.id, name: doc.name } : { t: "secret", id: doc.id, name: doc.name, timeoutMs: doc.timeoutMs };
    default:
      return err(`unknown frame type ${JSON.stringify(doc.t)}`);
  }
}

/** One frame as one line; the JSON is compact, so a payload can never contain a raw newline. */
export function encode(frame: ClientFrame | ServerFrame): string {
  return `${JSON.stringify(frame)}\n`;
}

export const isFrameError = (v: unknown): v is FrameError => isObject(v) && typeof v.error === "string";
