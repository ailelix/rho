/**
 * The two memory files: `MEMORY.md` (rho's own notes) and `USER.md` (what rho knows about the owner).
 * Plain markdown under the agent dir, capped by size in bytes, never truncated by rho.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export type MemoryName = "memory" | "user";
export const MEMORY_NAMES: readonly MemoryName[] = ["memory", "user"];

export interface MemoryPaths { memory: string; user: string }
export interface MemoryLimits { memoryBytes: number; userBytes: number }

const FILE: Record<MemoryName, string> = { memory: "MEMORY.md", user: "USER.md" };

const HEADER: Record<MemoryName, string> = {
  memory:
    "# rho's notes\n\nDurable facts and lessons worth keeping (one dated fact per line, e.g. `(2026-11-27)`; add `until 2026-12-15` to a fact that stops being true on a known date). Never store rho config/state, secrets, or one-off task progress; fix or delete stale notes.\n\n",
  user:
    "# What rho knows about the user\n\nDurable preferences, habits, and context about the user (one dated fact per line, e.g. `(2026-11-27)`; add `until 2026-12-15` to a fact that stops being true on a known date). Never store secrets.\n\n",
};

export function memoryPaths(agentDir: string): MemoryPaths {
  return { memory: join(agentDir, FILE.memory), user: join(agentDir, FILE.user) };
}

/** Which memory file a path names, if any. */
export function nameOf(path: string, p: MemoryPaths): MemoryName | undefined {
  return path === p.memory ? "memory" : path === p.user ? "user" : undefined;
}

/** Creates either file that is missing, with a header that explains it; never touches an existing one. */
export function ensureFiles(p: MemoryPaths): void {
  mkdirSync(dirname(p.memory), { recursive: true });
  for (const name of MEMORY_NAMES) {
    if (existsSync(p[name])) continue;
    writeFileSync(p[name], HEADER[name]);
  }
}

export const cap = (name: MemoryName, limits: MemoryLimits): number =>
  name === "memory" ? limits.memoryBytes : limits.userBytes;

export interface ReadMemory { text: Record<MemoryName, string>; over: MemoryName[]; errors: string[] }

/** How far past its cap a file is read before the rest is ignored: far enough to show what is there, not to hang. */
export const READ_SLACK = 65_536;

/**
 * Reads both files; a missing or unreadable one is empty. A file over its cap is reported and only a little past
 * the cap is read at all: a symlink to a 50 MB file must not land in every system prompt, and the prompt says it
 * is over the cap rather than showing megabytes.
 */
export function readMemory(p: MemoryPaths, limits: MemoryLimits): ReadMemory {
  const text = { memory: "", user: "" } as Record<MemoryName, string>;
  const over: MemoryName[] = [];
  const errors: string[] = [];
  for (const name of MEMORY_NAMES) {
    const max = cap(name, limits);
    try {
      const full = readFileSync(p[name], "utf8");
      if (Buffer.byteLength(full, "utf8") > max) {
        over.push(name);
        text[name] = cutTo(full, max + READ_SLACK);
      } else {
        text[name] = full;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${p[name]}: ${(e as Error).message}`);
      continue;
    }
  }
  return { text, over, errors };
}

/** The first `bytes` bytes of a UTF-8 string, without splitting a character. */
function cutTo(s: string, bytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= bytes) return s;
  const buf = Buffer.from(s, "utf8").subarray(0, bytes);
  const decoded = buf.toString("utf8");
  // A trailing partial character decodes to U+FFFD; drop it.
  return decoded.endsWith("\ufffd") ? decoded.slice(0, -1) : decoded;
}

/** Whether this content may replace the file. The cap is UTF-8 bytes, and the message says what to do. */
export function fits(name: MemoryName, content: string, limits: MemoryLimits): { ok: true } | { ok: false; why: string } {
  return fitsBytes(name, Buffer.byteLength(content, "utf8"), limits);
}

/** Whether a file of this many bytes fits; the same message as fits(). */
export function fitsBytes(name: MemoryName, bytes: number, limits: MemoryLimits): { ok: true } | { ok: false; why: string } {
  const max = cap(name, limits);
  if (bytes <= max) return { ok: true };
  return {
    ok: false,
    why: `${FILE[name]} would be ${bytes} bytes, over its cap of ${max}. Condense it first: drop what no longer matters, then write again.`,
  };
}

/** The size of a file on disk, or 0 when it does not exist. */
export function bytesOf(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}
