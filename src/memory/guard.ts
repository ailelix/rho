/**
 * The memory cap, enforced where the write happens: a `write` or `edit` to a memory file is checked before it
 * runs, and refused with the cap named when it would not fit. This is the only place the cap can hold — the
 * agent writes with the ordinary tools, so the check has to sit in front of them.
 */
import type { CheckResult } from "../approval/service.ts";
import { realish, resolveToolPath } from "../approval/call.ts";
import { bytesOf, fitsBytes, nameOf, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";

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
