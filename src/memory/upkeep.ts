/**
 * Built-in nightly memory upkeep: creates the one-time cron entry (`0 3 * * *`, silent, `memory` role)
 * and builds the recent-conversation material since the last successful upkeep run.
 */
import { basename } from "node:path";
import { withoutRecall, type NoteIndex } from "./notes.ts";
import { mtimeOf, readBounded, roleOf, sessionFiles, textOf } from "./recall.ts";

export const UPKEEP_SEEDED_KEY = "upkeep_seeded";
export const UPKEEP_SCHEDULE = "0 3 * * *";
/** The seeded entry's name; the migration that added names gives an older seeded entry the same one. */
export const UPKEEP_NAME = "Memory upkeep";
export const DEFAULT_MATERIAL_MAX_CHARS = 40_000;

/**
 * The built-in prompt before memory expiry (plan 04), kept verbatim: an install that still stores it in its
 * seeded upkeep entry is upgraded at startup, while any owner edit is left alone.
 */
export const UPKEEP_PROMPT_V1 = [
  "Maintain rho's memory files (MEMORY.md and USER.md) using the recent conversation material below and the current contents shown in <memory>.",
  "",
  "What to do:",
  "- Add durable facts worth keeping: the user's preferences and habits, stable machine/environment facts, and lessons learned (what worked and what failed).",
  "- Do not keep rho's own configuration or state (installed or working MCP servers, skills, approval rules, or .env contents), secrets, one-off task progress, or details easily found via memory_recall.",
  "- Merge duplicates, condense verbose lines, and delete notes that are stale or contradicted by the material.",
  "- Write one fact per line, dated e.g. `(2026-11-27)`. Record facts, not guesses.",
  "- Stay strictly under each file's byte cap.",
  "- Use read, write, or edit on the two absolute memory file paths only, and touch nothing else.",
  "- Do not verify claims by running commands; work only from the material and the current memory files.",
  "- Reply briefly summarizing what changed (or that no changes were needed).",
].join("\n");

export const UPKEEP_PROMPT_V2 = [
  "Maintain rho's memory files (MEMORY.md and USER.md) using the recent conversation material below and the current contents shown in <memory>.",
  "",
  "What to do:",
  "- Add durable facts worth keeping: the user's preferences and habits, stable machine/environment facts, and lessons learned (what worked and what failed).",
  "- Do not keep rho's own configuration or state (installed or working MCP servers, skills, approval rules, or .env contents), secrets, one-off task progress, or details easily found via memory_recall.",
  "- Merge duplicates, condense verbose lines, and delete notes that are stale or contradicted by the material.",
  "- Delete one-off facts whose date has passed, and add `until YYYY-MM-DD` to time-bound facts that lack it.",
  "- Write one fact per line, dated e.g. `(2026-11-27)`. Record facts, not guesses.",
  "- Stay strictly under each file's byte cap.",
  "- Use read, write, or edit on the two absolute memory file paths only, and touch nothing else.",
  "- Do not verify claims by running commands; work only from the material and the current memory files.",
  "- Reply briefly summarizing what changed (or that no changes were needed).",
].join("\n");

export const UPKEEP_PROMPT = [
  "Maintain rho's memory files (MEMORY.md and USER.md) and linked notes directory using the recent conversation material below, the current files in <memory>, and the notes index in <notes>.",
  "",
  "What to do:",
  "- Add durable facts worth keeping: put what applies to almost any conversation (user preferences, habits, standing rules, broad lessons) in MEMORY.md or USER.md, and facts about one particular thing (a machine, project, person, trip, or distilled points from material the owner sent) in notes under the notes directory.",
  "- Move lines about one particular thing out of MEMORY.md or USER.md into notes without keeping both copies. Only move a fact from a note into a file when it has proved to matter in most conversations.",
  "- Do not keep rho's own configuration or state (installed or working MCP servers, skills, approval rules, or .env contents), secrets, one-off task progress, or details easily found via memory_search.",
  "- Merge duplicate notes (write the survivor and empty the other so code deletes it), keeping `[[slug]]` links pointing at the survivor.",
  "- Split notes that exceed the note byte cap, and fix dangling `[[links]]`.",
  "- Widen keywords of notes that the recent conversations should have recalled, and replace generic keywords (listed in <notes>) with specific ones.",
  "- Merge duplicates, condense verbose lines, and delete facts that are stale or contradicted by the material.",
  "- Delete one-off facts whose date has passed, and add `until YYYY-MM-DD` to time-bound facts that lack it.",
  "- Write one fact per line, dated e.g. `(2026-11-27)`. Record facts, not guesses.",
  "- Stay strictly under each file's byte cap and each note's byte cap.",
  "- Use read, write, or edit on the two memory files and the notes directory only (plus memory_search and memory_status), and touch nothing else.",
  "- Do not verify claims by running commands; work only from the material, memory_search, the current memory files, and notes.",
  "- Reply briefly summarizing what changed (or that no changes were needed).",
].join("\n");

export function notesIndexText(index: NoteIndex, genericShare: number): string {
  const notes = index.all();
  const generic = [...index.generic(genericShare)].sort();
  const lines = ["<notes>"];
  for (const n of notes) {
    lines.push(`${n.slug} | ${n.keywords.join(", ")} | ${n.facts[0] ?? ""}`);
  }
  lines.push(`Generic keywords (recall nothing alone): ${generic.length > 0 ? generic.join(", ") : "(none)"}`);
  lines.push("</notes>");
  return lines.join("\n");
}

export interface UpkeepMaterial {
  text: string;
  messageCount: number;
  truncated: boolean;
}

/**
 * Collects owner and rho text messages (no tool calls or results) written strictly after `since`,
 * newest first, capped at `maxChars`. Uses session file `mtime` as a fast pre-filter, then filters
 * individual JSONL message entries by their `timestamp`.
 */
export function collectUpkeepMaterial(o: {
  root: string;
  since: Date;
  sessionsDir?: string;
  maxChars?: number;
}): UpkeepMaterial {
  const maxChars = o.maxChars ?? DEFAULT_MATERIAL_MAX_CHARS;
  const sinceMs = o.since.getTime();
  const files = sessionFiles(o.root, o.sessionsDir ?? "sessions")
    .map((f) => ({ f, m: mtimeOf(f) }))
    .filter((x) => x.m >= sinceMs)
    .sort((a, b) => b.m - a.m)
    .map((x) => x.f);

  const items: { at: Date; line: string }[] = [];
  for (const file of files) {
    let body: string;
    try {
      body = readBounded(file);
    } catch {
      continue;
    }
    const label = basename(file, ".jsonl");
    for (const raw of body.split("\n")) {
      if (!raw.trim()) continue;
      let rec: { type?: string; timestamp?: string; message?: { role?: string; content?: unknown } };
      try {
        rec = JSON.parse(raw);
      } catch {
        continue;
      }
      if (rec.type !== "message" || !rec.message || typeof rec.timestamp !== "string") continue;
      const at = new Date(rec.timestamp);
      if (Number.isNaN(at.getTime()) || at.getTime() <= sinceMs) continue;
      const role = roleOf(rec.message.role ?? "");
      if (!role) continue;
      const rawText = textOf(rec.message.content);
      const cleaned = role === "owner" ? withoutRecall(rawText) : rawText;
      const text = cleaned.replace(/\s+/g, " ").trim();
      if (!text) continue;
      items.push({ at, line: `${at.toISOString()} ${role} (${label}): ${text}` });
    }
  }

  items.sort((a, b) => b.at.getTime() - a.at.getTime());
  if (items.length === 0) return { text: "", messageCount: 0, truncated: false };

  const header = `Recent messages since ${o.since.toISOString()} (newest first):`;
  const capNote = `\n[Material capped at ${maxChars} characters; older messages omitted.]`;
  const lines: string[] = [header];
  let chars = header.length;
  let truncated = false;
  let included = 0;

  for (const item of items) {
    const addition = `\n${item.line}`;
    if (chars + addition.length + capNote.length > maxChars) {
      if (included === 0) {
        const avail = Math.max(0, maxChars - chars - capNote.length - 2);
        lines.push(`\n${item.line.slice(0, avail)}…`);
        included++;
      }
      truncated = true;
      break;
    }
    lines.push(addition);
    chars += addition.length;
    included++;
  }
  if (truncated) lines.push(capNote);

  return { text: lines.join(""), messageCount: included, truncated };
}
