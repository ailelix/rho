import type { ImageContent } from "@earendil-works/pi-ai";
import type { ApprovalChoice } from "../approval/view.ts";
import type { CommandInfo, StatusView } from "../gateway/platform.ts";
import type { HistoryEntry } from "../gateway/history.ts";
import type { RunRecord } from "../store/runs.ts";

export interface WebCompletionItem {
  value: string;
  label: string;
}

export const MAX_WEB_IMAGES = 10;
export const MAX_IMAGE_BASE64_CHARS = Math.ceil((20 * 1024 * 1024 * 4) / 3) + 64;

export interface WebSessionItem {
  id: string;
  short: string;
  title: string;
  where: string;
  /** The place id the session is attached to, or null when detached; the WebUI names its platform. */
  wherePlace: string | null;
  attachedHere: boolean;
  detached: boolean;
  running: boolean;
  turns: number;
  lastActive: number;
}

export interface WebApprovalRequest {
  id: string;
  tool: string;
  detail: string;
  fullDetail?: string;
  reasons: string[];
  alwaysRules: string[];
  choices: ApprovalChoice[];
  escalated?: string;
  session?: { short: string; title: string };
  attached?: boolean;
}

export interface WebSecretRequest {
  id: string;
  name: string;
}

export interface WebAttachedFile {
  token: string;
  name: string;
  size: number;
  mimeType: string;
  caption?: string;
  url: string;
}

export type WebClientFrame =
  | { type: "hello" }
  | { type: "message"; text: string; images?: ImageContent[] }
  | { type: "approve"; id: string; choice: ApprovalChoice }
  | { type: "secret"; id: string; value?: string }
  | { type: "complete"; text: string; seq?: number }
  | { type: "sessions" }
  | { type: "session_load"; target: string }
  | { type: "session_new" };

export type WebServerFrame =
  | {
      type: "welcome";
      status: StatusView;
      history: HistoryEntry[];
      sessions: WebSessionItem[];
      commands: CommandInfo[];
      activeProgress?: string;
      activeDetails: string[];
      pendingApprovals: WebApprovalRequest[];
      pendingSecrets: WebSecretRequest[];
    }
  | { type: "status"; status: StatusView }
  | { type: "history"; history: HistoryEntry[] }
  | { type: "sessions"; sessions: WebSessionItem[] }
  /** `images` are authenticated `/media/…` URLs; `imageCount` stays for clients that only know that much. */
  | { type: "user_message"; text: string; imageCount?: number; images?: string[] }
  /** `command` marks a slash command's output: the WebUI shows it preformatted instead of rendering it as markdown. */
  | { type: "reply"; text: string; command?: boolean }
  | { type: "btw"; text: string }
  | { type: "notice"; text: string }
  | { type: "cron_post"; text: string }
  | { type: "typing" }
  | { type: "progress"; line: string }
  | { type: "detail"; line: string }
  | { type: "finish_progress"; ok: boolean }
  | { type: "ack"; kind: "steered" | "queued" }
  | { type: "attach"; file: WebAttachedFile }
  | { type: "approval_request"; request: WebApprovalRequest }
  | { type: "approval_settled"; id: string; outcome: string }
  | { type: "secret_request"; request: WebSecretRequest }
  | { type: "secret_settled"; id: string; submitted: boolean }
  | { type: "completions"; items: WebCompletionItem[]; seq?: number }
  /** Activity: a run record was inserted or updated. */
  | { type: "activity_run"; run: RunRecord }
  /** Activity: the pinned "Running now" / "Waiting for you" lists may have changed. */
  | { type: "activity_pinned" }
  | { type: "error"; message: string };

const APPROVAL_CHOICES = new Set<ApprovalChoice>(["once", "session", "always", "deny"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseImages(raw: unknown): { ok: true; images?: ImageContent[] } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw)) return { ok: false, error: "images must be an array" };
  if (raw.length > MAX_WEB_IMAGES) return { ok: false, error: `too many images (max ${MAX_WEB_IMAGES})` };
  const out: ImageContent[] = [];
  for (const item of raw) {
    if (!isRecord(item)) return { ok: false, error: "image item must be an object" };
    if (typeof item.data !== "string" || item.data.length === 0 || item.data.length > MAX_IMAGE_BASE64_CHARS) {
      return { ok: false, error: "invalid image data" };
    }
    if (typeof item.mimeType !== "string" || !item.mimeType.startsWith("image/")) {
      return { ok: false, error: "image mimeType must start with image/" };
    }
    out.push({ type: "image", data: item.data, mimeType: item.mimeType });
  }
  return out.length ? { ok: true, images: out } : { ok: true };
}

/** Strictly parses and validates an incoming WebSocket client frame. */
export function parseWebClientFrame(raw: string): { ok: true; frame: WebClientFrame } | { ok: false; error: string } {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid JSON frame" };
  }
  if (!isRecord(obj) || typeof obj.type !== "string") {
    return { ok: false, error: "frame must be an object with a string type" };
  }

  switch (obj.type) {
    case "hello":
      return { ok: true, frame: { type: "hello" } };
    case "sessions":
      return { ok: true, frame: { type: "sessions" } };
    case "session_new":
      return { ok: true, frame: { type: "session_new" } };
    case "message": {
      if (typeof obj.text !== "string") return { ok: false, error: "message.text must be a string" };
      const parsedImages = parseImages(obj.images);
      if (!parsedImages.ok) return parsedImages;
      if (!obj.text.trim() && !parsedImages.images?.length) {
        return { ok: false, error: "message must contain text or at least one image" };
      }
      return {
        ok: true,
        frame: {
          type: "message",
          text: obj.text,
          ...(parsedImages.images ? { images: parsedImages.images } : {}),
        },
      };
    }
    case "approve": {
      if (typeof obj.id !== "string" || !obj.id.trim()) return { ok: false, error: "approve.id must be a non-empty string" };
      if (typeof obj.choice !== "string" || !APPROVAL_CHOICES.has(obj.choice as ApprovalChoice)) {
        return { ok: false, error: "invalid approval choice" };
      }
      return { ok: true, frame: { type: "approve", id: obj.id, choice: obj.choice as ApprovalChoice } };
    }
    case "secret": {
      if (typeof obj.id !== "string" || !obj.id.trim()) return { ok: false, error: "secret.id must be a non-empty string" };
      if (obj.value !== undefined && typeof obj.value !== "string") {
        return { ok: false, error: "secret.value must be a string if provided" };
      }
      return {
        ok: true,
        frame: { type: "secret", id: obj.id, ...(obj.value !== undefined ? { value: obj.value } : {}) },
      };
    }
    case "complete": {
      if (typeof obj.text !== "string") return { ok: false, error: "complete.text must be a string" };
      if (obj.seq !== undefined && typeof obj.seq !== "number") return { ok: false, error: "complete.seq must be a number" };
      return { ok: true, frame: { type: "complete", text: obj.text, ...(obj.seq !== undefined ? { seq: obj.seq } : {}) } };
    }
    case "session_load": {
      if (typeof obj.target !== "string" || !obj.target.trim()) {
        return { ok: false, error: "session_load.target must be a non-empty string" };
      }
      return { ok: true, frame: { type: "session_load", target: obj.target.trim() } };
    }
    default:
      return { ok: false, error: `unknown frame type: ${obj.type}` };
  }
}

export function stringifyWebFrame(frame: WebServerFrame): string {
  return JSON.stringify(frame);
}
