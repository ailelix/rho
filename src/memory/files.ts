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
  memory: "# rho's notes\n\nWhat rho has learned that is worth keeping. rho maintains this file; you may read and edit it.\n\n",
  user: "# What rho knows about the owner\n\nFacts about the owner that rho should keep in mind. rho maintains this file.\n\n",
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

/** Reads both files; a missing or unreadable one is empty. A file over its cap is reported, never truncated. */
export function readMemory(p: MemoryPaths, limits: MemoryLimits): ReadMemory {
  const text = { memory: "", user: "" } as Record<MemoryName, string>;
  const over: MemoryName[] = [];
  const errors: string[] = [];
  for (const name of MEMORY_NAMES) {
    try {
      text[name] = readFileSync(p[name], "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") errors.push(`${p[name]}: ${(e as Error).message}`);
      continue;
    }
    if (Buffer.byteLength(text[name], "utf8") > cap(name, limits)) over.push(name);
  }
  return { text, over, errors };
}

/** Whether this content may replace the file. The cap is UTF-8 bytes, and the message says what to do. */
export function fits(name: MemoryName, content: string, limits: MemoryLimits): { ok: true } | { ok: false; why: string } {
  const bytes = Buffer.byteLength(content, "utf8");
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
