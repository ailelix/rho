/**
 * The memory cap, enforced where the write happens: a `write` or `edit` to a memory file or note is checked before it
 * runs, and refused with the reason named when it would not fit or is malformed. This is the only place the rules
 * can hold — the agent writes with the ordinary tools, so the check has to sit in front of them.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, sep } from "node:path";
import type { CheckResult } from "../approval/service.ts";
import { realish, resolveToolPath } from "../approval/call.ts";
import { bytesOf, fitsBytes, nameOf, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";
import { parseNote, SLUG_RE } from "./notes.ts";

interface GuardEnv { paths: MemoryPaths; limits: MemoryLimits; workspace: string; home: string }

/** Which memory file a path names, after pi's own path resolution (`~`, `@`, `file://`, Unicode spaces, relative to the workspace) and symlinks. */
function memoryFile(raw: string, o: GuardEnv): { name: MemoryName; real: string } | undefined {
  let resolved: string;
  try {
    resolved = resolveToolPath(raw, o);
  } catch {
    return undefined;
  }
  const real = realish(resolved);
  const name = nameOf(real, { memory: realish(o.paths.memory), user: realish(o.paths.user) });
  return name ? { name, real } : undefined;
}

type Edit = { oldText: string; newText: string };

const isEditObj = (e: unknown): e is Edit =>
  !!e && typeof e === "object" && !Array.isArray(e) && typeof (e as Edit).oldText === "string" && typeof (e as Edit).newText === "string";

/**
 * The edits of an `edit` call, matching pi's prepareEditArguments:
 * - `edits` as an array, a single `{ oldText, newText }` object, or a JSON string of either
 * - plus optional top-level `oldText`/`newText` appended to `edits` (or used alone).
 */
function editsOf(input: Record<string, unknown>): Edit[] | undefined {
  let rawEdits: unknown = input.edits;
  if (typeof rawEdits === "string") {
    try {
      const parsed: unknown = JSON.parse(rawEdits);
      if (Array.isArray(parsed)) rawEdits = parsed;
      else if (isEditObj(parsed)) rawEdits = [parsed];
      else return undefined;
    } catch {
      return undefined;
    }
  } else if (isEditObj(rawEdits)) {
    rawEdits = [rawEdits];
  }

  let edits: Edit[] = [];
  if (rawEdits !== undefined) {
    if (!Array.isArray(rawEdits) || !rawEdits.every(isEditObj)) return undefined;
    edits = [...rawEdits];
  }

  if (input.oldText !== undefined || input.newText !== undefined) {
    if (!isEditObj(input)) return undefined;
    edits.push({ oldText: input.oldText, newText: input.newText });
  }

  return edits.length > 0 ? edits : undefined;
}

/**
 * Checks a tool call against the memory caps. Returns a denial to show the agent, or undefined to let the call
 * go on to approval as usual. A `write` leaves its content; an `edit` leaves the file's current size changed by
 * each edit's new text minus the text it replaces. Unrecognized shapes on a memory file fail closed.
 */
export function memoryCapDenial(call: { tool: string; input: Record<string, unknown> }, o: GuardEnv): CheckResult | undefined {
  if (call.tool !== "write" && call.tool !== "edit") return undefined;
  const raw = typeof call.input.path === "string" ? call.input.path : "";
  const file = raw ? memoryFile(raw, o) : undefined;
  if (!file) return undefined;
  let bytes: number;
  if (call.tool === "write") {
    if (typeof call.input.content !== "string") {
      return { allow: false, why: "the memory write cannot be measured (content is not a string)", endRun: false };
    }
    bytes = Buffer.byteLength(call.input.content, "utf8");
  } else {
    const edits = editsOf(call.input);
    if (!edits) {
      return { allow: false, why: "the memory edit cannot be measured (unrecognized edit shape)", endRun: false };
    }
    bytes = bytesOf(file.real) + edits.reduce((n, e) => n + Buffer.byteLength(e.newText, "utf8") - Buffer.byteLength(e.oldText, "utf8"), 0);
  }
  const verdict = fitsBytes(file.name, bytes, o.limits);
  if (verdict.ok) return undefined;
  return { allow: false, why: `the memory file is full: ${verdict.why}`, endRun: false };
}

export function validateNote(slug: string, content: string, noteBytes: number): string | undefined {
  if (!SLUG_RE.test(slug)) {
    return `invalid note slug "${slug}"`;
  }
  // An emptied note is how a note is retired (merged away, or wrong): upkeep deletes it in code. Writing it
  // empty must pass, or upkeep, which can only write, could never remove a duplicate.
  if (content.trim() === "") return undefined;
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > noteBytes) {
    return `note "${slug}.md" would be ${bytes} bytes, over its cap of ${noteBytes}`;
  }
  const parsed = parseNote(content, slug);
  if (!parsed.ok) return parsed.why;
  if (parsed.keywords.length === 0) {
    return "a note needs keywords in its frontmatter";
  }
  return undefined;
}

export function noteDenial(
  call: { tool: string; input: Record<string, unknown> },
  o: GuardEnv & { notesDir: string; noteBytes: number },
): CheckResult | undefined {
  if (call.tool !== "write" && call.tool !== "edit") return undefined;
  const raw = typeof call.input.path === "string" ? call.input.path : "";
  if (!raw) return undefined;
  let resolved: string;
  try {
    resolved = resolveToolPath(raw, o);
  } catch {
    return undefined;
  }
  const real = realish(resolved);
  const notesRoot = realish(o.notesDir);
  if (real !== notesRoot && !real.startsWith(`${notesRoot}${sep}`)) return undefined;
  if (!real.endsWith(".md")) return undefined;

  if (dirname(real) !== notesRoot) {
    return { allow: false, why: `notes live directly in ${o.notesDir}`, endRun: false };
  }

  const slug = basename(real, ".md");
  let nextText: string;
  if (call.tool === "write") {
    if (typeof call.input.content !== "string") {
      return { allow: false, why: "the note write cannot be measured (content is not a string)", endRun: false };
    }
    nextText = call.input.content;
  } else {
    const edits = editsOf(call.input);
    if (!edits) {
      return { allow: false, why: "the note edit cannot be measured (unrecognized edit shape)", endRun: false };
    }
    let current: string;
    try {
      current = readFileSync(real, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      return { allow: false, why: `the note edit cannot be read: ${(e as Error).message}`, endRun: false };
    }
    nextText = current;
    for (const edit of edits) {
      const idx = nextText.indexOf(edit.oldText);
      if (idx < 0) return undefined;
      nextText = nextText.slice(0, idx) + edit.newText + nextText.slice(idx + edit.oldText.length);
    }
  }

  const reason = validateNote(slug, nextText, o.noteBytes);
  if (reason) return { allow: false, why: reason, endRun: false };
  return undefined;
}
