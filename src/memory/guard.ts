/**
 * The memory cap, enforced where the write happens: a `write` or `edit` to a memory file is checked before it
 * runs, and refused with the cap named when it would not fit. This is the only place the cap can hold — the
 * agent writes with the ordinary tools, so the check has to sit in front of them.
 */
import type { CheckResult } from "../approval/service.ts";
import { realish, resolveToolPath } from "../approval/call.ts";
import { bytesOf, fitsBytes, nameOf, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";

interface GuardEnv { paths: MemoryPaths; limits: MemoryLimits; workspace: string; home: string }

/** Which memory file a path names, after pi's own path resolution (`~`, `@`, relative to the workspace) and symlinks. */
function memoryFile(raw: string, o: GuardEnv): { name: MemoryName; real: string } | undefined {
  const real = realish(resolveToolPath(raw, o));
  const name = nameOf(real, { memory: realish(o.paths.memory), user: realish(o.paths.user) });
  return name ? { name, real } : undefined;
}

type Edit = { oldText: string; newText: string };

/** The edits of an `edit` call: pi's `edits` list, or its single-edit `oldText`/`newText` form. */
function editsOf(input: Record<string, unknown>): Edit[] | undefined {
  const ok = (e: unknown): e is Edit => !!e && typeof e === "object" && typeof (e as Edit).oldText === "string" && typeof (e as Edit).newText === "string";
  if (Array.isArray(input.edits)) return input.edits.every(ok) ? (input.edits as Edit[]) : undefined;
  return ok(input) ? [input] : undefined;
}

/**
 * Checks a tool call against the memory caps. Returns a denial to show the agent, or undefined to let the call
 * go on to approval as usual. A `write` leaves its content; an `edit` leaves the file's current size changed by
 * each edit's new text minus the text it replaces.
 */
export function memoryCapDenial(call: { tool: string; input: Record<string, unknown> }, o: GuardEnv): CheckResult | undefined {
  if (call.tool !== "write" && call.tool !== "edit") return undefined;
  const raw = typeof call.input.path === "string" ? call.input.path : "";
  const file = raw ? memoryFile(raw, o) : undefined;
  if (!file) return undefined;
  let bytes: number;
  if (call.tool === "write") {
    if (typeof call.input.content !== "string") return undefined;
    bytes = Buffer.byteLength(call.input.content, "utf8");
  } else {
    const edits = editsOf(call.input);
    if (!edits) return undefined;
    bytes = bytesOf(file.real) + edits.reduce((n, e) => n + Buffer.byteLength(e.newText, "utf8") - Buffer.byteLength(e.oldText, "utf8"), 0);
  }
  const verdict = fitsBytes(file.name, bytes, o.limits);
  if (verdict.ok) return undefined;
  return { allow: false, why: `the memory file is full: ${verdict.why}`, endRun: false };
}
