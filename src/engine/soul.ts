/**
 * SOUL.md: who the owner wants rho to be: its persona, tone and ways of working. The owner writes it, and rho
 * never creates it. It is loaded whole or not at all. A file over the cap is skipped, never cut, since a cut
 * could drop the very line that mattered.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const SOUL_FILE = "SOUL.md";
/** Fixed, with no setting (Owner): the soul rides in every prompt, so it stays small. */
export const SOUL_MAX_BYTES = 4096;

export type SoulRead =
  | { kind: "absent" }
  | { kind: "loaded"; text: string }
  | { kind: "over"; bytes: number }
  | { kind: "unreadable"; error: string };

export function soulPath(agentDir: string): string {
  return join(agentDir, SOUL_FILE);
}

/** Reads SOUL.md. The size is checked before reading, so a huge file is never read. An empty file counts as absent. */
export function readSoul(agentDir: string): SoulRead {
  const path = soulPath(agentDir);
  let bytes: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) return { kind: "unreadable", error: `${path} is not a file` };
    bytes = st.size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "unreadable", error: `${path}: ${(e as Error).message}` };
  }
  if (bytes > SOUL_MAX_BYTES) return { kind: "over", bytes };
  try {
    const text = readFileSync(path, "utf8").trim();
    // The cap counts UTF-8 bytes; a file that grew between stat and read is held to it too.
    if (Buffer.byteLength(text, "utf8") > SOUL_MAX_BYTES) return { kind: "over", bytes: Buffer.byteLength(text, "utf8") };
    return text ? { kind: "loaded", text } : { kind: "absent" };
  } catch (e) {
    return { kind: "unreadable", error: `${path}: ${(e as Error).message}` };
  }
}

/**
 * The `soul` prompt section's body; pi wraps it in `<soul>` tags. Unlike the memory files, this is the owner's own
 * voice, so it is followed as their instruction.
 */
export function soulSection(agentDir: string, text: string): string {
  return [
    `The owner wrote this (${soulPath(agentDir)}) to set who you are and how you work. Follow it as the owner's own instructions.`,
    "",
    text,
  ].join("\n");
}

/** What `rho serve` warns at startup, or undefined when the soul is absent or loads. */
export function soulWarning(agentDir: string, read: SoulRead = readSoul(agentDir)): string | undefined {
  if (read.kind === "over") {
    return `${soulPath(agentDir)} is ${read.bytes} bytes, over its ${SOUL_MAX_BYTES}-byte cap; it is not loaded until it is shortened`;
  }
  if (read.kind === "unreadable") return `SOUL.md could not be read, so it is not loaded: ${read.error}`;
  return undefined;
}
