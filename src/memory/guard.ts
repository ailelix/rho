/**
 * The memory cap, enforced where the write happens: a `write` or `edit` to a memory file is checked before it
 * runs, and refused with the cap named when it would not fit. This is the only place the cap can hold — the
 * agent writes with the ordinary tools, so the check has to sit in front of them.
 */
import type { CheckResult } from "../approval/service.ts";
import { fits, nameOf, type MemoryLimits, type MemoryPaths } from "./files.ts";

/** The content a `write` would leave in the file, or undefined when the call is not a memory-file write. */
function proposed(call: { tool: string; input: Record<string, unknown> }, paths: MemoryPaths): { name: "memory" | "user"; content: string } | undefined {
  if (call.tool !== "write") return undefined;
  const path = typeof call.input.path === "string" ? call.input.path : "";
  const name = path ? nameOf(path, paths) : undefined;
  if (!name || typeof call.input.content !== "string") return undefined;
  return { name, content: call.input.content };
}

/**
 * Checks a tool call against the memory caps. Returns a denial to show the agent, or undefined to let the call
 * go on to approval as usual.
 */
export function memoryCapDenial(
  call: { tool: string; input: Record<string, unknown> },
  o: { paths: MemoryPaths; limits: MemoryLimits },
): CheckResult | undefined {
  const w = proposed(call, o.paths);
  if (!w) return undefined;
  const verdict = fits(w.name, w.content, o.limits);
  if (verdict.ok) return undefined;
  return { allow: false, why: `the memory file is full: ${verdict.why}`, endRun: false };
}
