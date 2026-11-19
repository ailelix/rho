/**
 * Recall: search past sessions for what was said. It scans pi's JSONL session files line by line and matches
 * substrings, so a two-character Chinese word is found — no tokenizer to miss it — and an English word is
 * matched case-insensitively. A query's regex metacharacters are literal, because nothing is compiled.
 */
import { openSync, readSync, closeSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface Hit { sessionFile: string; at: Date; role: "owner" | "rho"; snippet: string; score: number }

export interface RecallOptions {
  /** `<data_dir>`: `sessions/` and `cron/` are searched under it. */
  root: string;
  /** Where session files live, relative to root; defaults to "sessions". */
  sessionsDir?: string;
  limit?: number;
  maxChars?: number;
}

const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_CHARS = 4000;
const SNIPPET = 260;

/** The text of one message body, whether pi stored it as a string or as content parts. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: string; text?: string } => typeof p === "object" && p !== null)
    .map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : ""))
    .join(" ");
}

/** The owner's turn or rho's: a user message is the owner speaking; an assistant message is rho. */
const roleOf = (r: string): "owner" | "rho" | undefined =>
  r === "user" ? "owner" : r === "assistant" ? "rho" : undefined;

/** A file's modification time in ms, or 0 when it cannot be read. */
function mtimeOf(f: string): number {
  try {
    return statSync(f).mtimeMs;
  } catch {
    return 0;
  }
}

/** How much of one session file recall reads: a session is text, and a 10 MB one is not worth scanning whole. */
export const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Reads at most MAX_FILE_BYTES of a file, so a huge session cannot stall the event loop for long. */
function readBounded(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = Math.min(statSync(file).size, MAX_FILE_BYTES);
    const buf = Buffer.allocUnsafe(size);
    const n = readSync(fd, buf, 0, size, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Every session file under the root, newest name first (pi names them by timestamp). */
function sessionFiles(root: string, sessionsDir: string): string[] {
  const dir = join(root, sessionsDir);
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: { name: string; isDirectory(): boolean }[];
    try {
      entries = readdirSyncWithTypes(d);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".jsonl")) out.push(p);
    }
  };
  walk(dir);
  return out;
}

/** A directory's entries; a directory that vanished between calls throws and is treated as empty above. */
function readdirSyncWithTypes(d: string): { name: string; isDirectory(): boolean }[] {
  return readdirSync(d, { withFileTypes: true }).map((e) => ({ name: e.name, isDirectory: () => e.isDirectory() }));
}

/** A snippet around the first term that appears, cut to a readable window. */
function snippetAround(text: string, terms: readonly string[]): string {
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t);
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  const from = Math.max(0, at - Math.floor(SNIPPET / 3));
  const piece = text.slice(from, from + SNIPPET).replace(/\s+/g, " ").trim();
  return `${from > 0 ? "…" : ""}${piece}${from + SNIPPET < text.length ? "…" : ""}`;
}

export function recall(query: string, o: RecallOptions): Hit[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const limit = o.limit ?? DEFAULT_LIMIT;
  const maxChars = o.maxChars ?? DEFAULT_MAX_CHARS;
  const hits: Hit[] = [];
  let spent = 0;

  // Newest first by the file's own time, not by its path: a platform directory does not order against another.
  const files = sessionFiles(o.root, o.sessionsDir ?? "sessions")
    .map((f) => ({ f, m: mtimeOf(f) }))
    .sort((a, b) => b.m - a.m)
    .map((x) => x.f);
  for (const file of files) {
    let body: string;
    try {
      body = readBounded(file);
    } catch {
      continue;
    }
    for (const line of body.split("\n")) {
      if (!line.trim()) continue;
      let rec: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown } };
      try {
        rec = JSON.parse(line);
      } catch {
        continue;   // a half-written line from a killed process is skipped, not fatal
      }
      if (rec.type !== "message" || !rec.message) continue;
      const role = roleOf(rec.message.role ?? "");
      if (!role) continue;
      const text = textOf(rec.message.content);
      if (!text) continue;
      const lower = text.toLowerCase();
      if (!terms.every((t) => lower.includes(t))) continue;
      const snippet = snippetAround(text, terms);
      if (spent + snippet.length > maxChars) return hits;
      spent += snippet.length;
      // A turn matching more terms and saying less is a better hit; the newest are first on a tie.
      hits.push({
        sessionFile: file,
        at: new Date(rec.timestamp ?? 0),
        role,
        snippet,
        score: terms.length / Math.max(1, Math.log10(text.length + 10)),
      });
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
