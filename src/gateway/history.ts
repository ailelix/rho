/**
 * Reads a pi session JSONL file back to its start and projects it into TUI transcript items:
 * user messages, events for the prompts rho sent itself, succeeded tool calls (detailed mode only), assistant replies, and a single
 * marker where earlier messages were compacted.
 */
import { open, type FileHandle } from "node:fs/promises";
import { detailLine, recallDetailLine } from "./progress.ts";
import { recalledSlugs, withoutRecall } from "../memory/notes.ts";
import { parseSkillBlock } from "../skills/invoke.ts";
import { visible } from "../utils/visible.ts";
import type { MediaStore } from "../store/media.ts";
import { internalPrompt, type InternalPrompt } from "./internal-prompts.ts";

export type HistoryEntry =
  | { kind: "compacted" }
  /** A prompt rho sent itself (a resume, a reflect revision, a subagent's report), not the owner's words. */
  | ({ kind: "event" } & InternalPrompt)
  /** `images` are `/media/…` URLs for the owner's image attachments, cached so the WebUI can show them. */
  | { kind: "you"; text: string; steer?: boolean; images?: string[] }
  | { kind: "tool"; line: string }
  | { kind: "rho"; text: string };

export const MAX_SESSION_FILE_BYTES = 32 * 1024 * 1024;

interface RawEntry {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  timestamp?: unknown;
  firstKeptEntryId?: unknown;
  message?: {
    role?: unknown;
    content?: unknown;
    stopReason?: unknown;
    errorMessage?: unknown;
    toolCallId?: unknown;
    toolName?: unknown;
    isError?: unknown;
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Extracts text parts (and notes image-only user attachments) from a pi message content value. */
function messageText(content: unknown, includeImageNote: boolean): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const texts: string[] = [];
  let hasImage = false;
  for (const part of content) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") texts.push(part.text);
    else if (part.type === "image") hasImage = true;
  }
  const joined = texts.join("\n");
  if (includeImageNote && hasImage) return joined ? `${joined}\n[image]` : "[image]";
  return joined;
}

/** Caches the image parts of a user message, returning the URLs the WebUI can show. */
async function cacheImages(media: MediaStore, content: unknown): Promise<string[]> {
  if (!Array.isArray(content)) return [];
  const urls: string[] = [];
  for (const part of content) {
    if (!isRecord(part) || part.type !== "image") continue;
    if (typeof part.data !== "string" || typeof part.mimeType !== "string") continue;
    try {
      const url = await media.putImageBase64(part.data, part.mimeType);
      if (url) urls.push(url);
    } catch {
      // A failed cache write must not break the transcript; the text still says there was an image.
    }
  }
  return urls;
}

/** Walks the active branch from the last entry back to the root, falling back to file order when unlinked. */
function activePath(entries: RawEntry[]): RawEntry[] {
  if (entries.length === 0) return [];
  const byId = new Map<string, RawEntry>();
  for (const entry of entries) {
    if (typeof entry.id === "string") byId.set(entry.id, entry);
  }
  const leaf = entries[entries.length - 1]!;
  if (byId.size === 0 || typeof leaf.id !== "string") return entries;
  const path: RawEntry[] = [];
  const seen = new Set<string>();
  let cur: RawEntry | undefined = leaf;
  while (cur) {
    if (typeof cur.id === "string") {
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
    }
    path.push(cur);
    cur = typeof cur.parentId === "string" ? byId.get(cur.parentId) : undefined;
  }
  path.reverse();
  return path;
}

/** Reads a session file (bounded to its tail) and parses its JSONL entries, skipping malformed lines. */
async function readSessionEntries(file: string): Promise<{ parsed: RawEntry[]; tailed: boolean }> {
  let raw: string;
  let tailed = false;
  let fh: FileHandle | undefined;
  try {
    fh = await open(file, "r");
    const stat = await fh.stat();
    if (!stat.isFile()) return { parsed: [], tailed: false };
    const len = Math.min(stat.size, MAX_SESSION_FILE_BYTES);
    const offset = Math.max(0, stat.size - MAX_SESSION_FILE_BYTES);
    tailed = offset > 0;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, offset);
    raw = buf.subarray(0, bytesRead).toString("utf8");
    if (tailed) {
      const nl = raw.indexOf("\n");
      raw = nl >= 0 ? raw.slice(nl + 1) : "";
    }
  } catch {
    return { parsed: [], tailed: false };
  } finally {
    if (fh !== undefined) try { await fh.close(); } catch { /* ignore */ }
  }

  const parsed: RawEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as RawEntry;
      if (isRecord(entry) && entry.type !== "session") parsed.push(entry);
    } catch {
      // Skip malformed lines cleanly.
    }
  }
  return { parsed, tailed };
}

/** Whether a session JSONL file exists and contains at least one message entry. */
export async function hasSessionMessages(file: string): Promise<boolean> {
  const { parsed } = await readSessionEntries(file);
  return parsed.some((e) => e.type === "message");
}

/**
 * Projects a session's JSONL conversation into transcript entries. Missing or unreadable files yield `[]`,
 * files above `MAX_SESSION_FILE_BYTES` read the bounded tail with a compaction marker, malformed lines are skipped,
 * and tool calls are included only when `detailed` is true.
 */
/** `skillsRoot` (rho's `<agentDir>/skills`) lets real `/skill` invocations show as `🧩 name`; without it none collapse. */
export async function readSessionHistory(file: string, detailed: boolean, media?: MediaStore, skillsRoot?: string): Promise<HistoryEntry[]> {
  const { parsed, tailed } = await readSessionEntries(file);

  const path = activePath(parsed);
  let compactionIdx = -1;
  for (let i = path.length - 1; i >= 0; i--) {
    if (path[i]!.type === "compaction") { compactionIdx = i; break; }
  }

  const out: HistoryEntry[] = [];
  let kept: RawEntry[];
  if (compactionIdx >= 0) {
    out.push({ kind: "compacted" });
    const compaction = path[compactionIdx]!;
    const firstKeptId = typeof compaction.firstKeptEntryId === "string" ? compaction.firstKeptEntryId : undefined;
    const keptIdx = firstKeptId
      ? path.slice(0, compactionIdx).findIndex((e) => e.id === firstKeptId)
      : -1;
    kept = [
      ...(keptIdx >= 0 ? path.slice(keptIdx, compactionIdx) : []),
      ...path.slice(compactionIdx + 1),
    ];
  } else {
    if (tailed) out.push({ kind: "compacted" });
    kept = path;
  }

  const pendingCalls = new Map<string, { name: string; args: unknown }>();
  let inRun = false;

  for (const entry of kept) {
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const msg = entry.message;
    const role = msg.role;

    if (role === "user") {
      const raw = messageText(msg.content, true);
      const text = withoutRecall(raw);
      if (!text.trim()) continue;
      const skill = skillsRoot ? parseSkillBlock(text, skillsRoot) : undefined;
      const internal = internalPrompt(text);
      if (internal) {
        // A revision replaces the reply reflect held back, which was never posted.
        if (internal.event === "revised" && out[out.length - 1]?.kind === "rho") out.pop();
        out.push({ kind: "event", ...internal });
        inRun = true;
        continue;
      }
      const images = media ? await cacheImages(media, msg.content) : [];
      out.push({
        kind: "you",
        text: skill ? `🧩 ${skill.name}${skill.rest ? `\n\n${skill.rest}` : ""}` : text,
        ...(inRun ? { steer: true } : {}),
        ...(images.length ? { images } : {}),
      });
      const recalled = detailed ? recalledSlugs(raw) : [];
      if (recalled.length) out.push({ kind: "tool", line: recallDetailLine(recalled) });
      inRun = true;
      continue;
    }

    if (role === "assistant") {
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!isRecord(part) || part.type !== "toolCall") continue;
          if (typeof part.id === "string" && typeof part.name === "string") {
            pendingCalls.set(part.id, { name: part.name, args: part.arguments });
          }
        }
      }
      const stopReason = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      const text = messageText(msg.content, false);
      if (text.trim()) {
        out.push({ kind: "rho", text });
      } else if (stopReason === "error") {
        const reason = typeof msg.errorMessage === "string" ? visible(msg.errorMessage, false) : "unknown error";
        out.push({ kind: "rho", text: `⚠️ Something went wrong: ${reason}` });
      } else if (stopReason === "aborted") {
        out.push({ kind: "rho", text: "Stopped." });
      }
      if (stopReason !== "toolUse") inRun = false;
      continue;
    }

    if (role === "toolResult") {
      const id = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
      const call = id ? pendingCalls.get(id) : undefined;
      if (id) pendingCalls.delete(id);
      if (detailed && msg.isError !== true) {
        const name = typeof msg.toolName === "string" ? msg.toolName : call?.name ?? "tool";
        out.push({ kind: "tool", line: detailLine(name, call?.args ?? {}) });
      }
      inRun = true;
    }
  }

  return out;
}

/** One tool call inside a run's time window, for Activity's run detail. */
export interface RunToolCall {
  tool: string;
  argsHead: string;
  resultHead?: string;
  isError?: boolean;
}

const atMillis = (v: unknown): number | undefined => {
  if (typeof v !== "string") return undefined;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? undefined : ms;
};

const headOf = (v: unknown): string => {
  if (typeof v === "string") return v.slice(0, 200);
  try {
    return JSON.stringify(v ?? {}).slice(0, 200);
  } catch {
    return "";
  }
};

/** Tool calls whose assistant message falls between `fromMs` and `toMs`, paired with their results when present. */
export async function readRunToolCalls(file: string, fromMs: number, toMs: number): Promise<RunToolCall[]> {
  const { parsed } = await readSessionEntries(file);
  const path = activePath(parsed);
  const awaiting = new Map<string, RunToolCall>();
  const out: RunToolCall[] = [];

  for (const entry of path) {
    if (entry.type !== "message" || !isRecord(entry.message)) continue;
    const msg = entry.message;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      const at = atMillis(entry.timestamp);
      if (at === undefined || at < fromMs || at > toMs) continue;
      for (const part of msg.content) {
        if (!isRecord(part) || part.type !== "toolCall") continue;
        if (typeof part.name !== "string") continue;
        const call: RunToolCall = { tool: part.name, argsHead: headOf(part.arguments) };
        if (typeof part.id === "string") awaiting.set(part.id, call);
        out.push(call);
      }
      continue;
    }
    if (msg.role !== "toolResult") continue;
    const id = typeof msg.toolCallId === "string" ? msg.toolCallId : undefined;
    const call = id ? awaiting.get(id) : undefined;
    if (!call) continue;
    if (id) awaiting.delete(id);
    call.resultHead = messageText(msg.content, false).slice(0, 200);
    if (msg.isError === true) call.isError = true;
  }
  return out;
}
