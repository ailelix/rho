import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface ToolCall {
  tool: string; // pi's tool name: "bash", "write", "mcp__gmail__send_email", …
  input: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  namespace?: string; // pi's namespace name, e.g. "mcp__gmail"
}

/** How many dangling links `realish` follows in a row before it stops (the kernel's ELOOP bound). */
const MAX_HOPS = 40;

/**
 * Symlinks resolved on the deepest existing ancestor; the remaining segments are re-appended. A dangling link
 * is followed to its target, resolved from the link's real directory, since a write through it lands there.
 */
export function realish(p: string): string {
  return follow(p, 0);
}

function follow(p: string, hops: number): string {
  const cur = resolve(p);
  try {
    return realpathSync(cur);
  } catch { /* missing, a dangling link, or a loop */ }
  const parent = dirname(cur);
  if (parent === cur) return cur;
  const here = join(follow(parent, hops), basename(cur));
  if (hops < MAX_HOPS) {
    try {
      if (lstatSync(here).isSymbolicLink()) return follow(resolve(dirname(here), readlinkSync(here)), hops + 1);
    } catch { /* nothing there */ }
  }
  return here;
}

export interface PathEnv { workspace: string; home: string }

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Mirrors pi's resolveToCwd: normalizes Unicode spaces, strips a leading "@", expands "~",
 * converts `file://` URLs via fileURLToPath, and resolves relative paths against the workspace.
 */
export function resolveToolPath(raw: string, env: PathEnv): string {
  let p = raw.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p === "~") p = env.home;
  else if (p.startsWith("~/")) p = join(env.home, p.slice(2));
  else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
  return isAbsolute(p) ? resolve(p) : resolve(env.workspace, p);
}

const PATH_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"]);
const DEFAULT_TO_WORKSPACE = new Set(["ls", "grep", "find"]);

export function callPath(call: ToolCall, env: PathEnv): string | undefined {
  if (!PATH_TOOLS.has(call.tool)) return undefined;
  const p = call.input.path;
  if (typeof p === "string" && p !== "") return resolveToolPath(p, env);
  return DEFAULT_TO_WORKSPACE.has(call.tool) ? resolve(env.workspace) : undefined;
}

const MAX_DESCRIPTION = 1000;
const MAX_DECIDER_DETAIL = 16_000;
const DECIDER_HEAD = 8_000;
const DECIDER_TAIL = 8_000;

function fullCallText(call: ToolCall): string {
  if (call.tool === "bash" && typeof call.input.command === "string") return call.input.command;
  if ((call.tool === "write" || call.tool === "edit") && typeof call.input.path === "string") return call.input.path;
  return JSON.stringify(call.input) ?? "";
}

export function describeCall(call: ToolCall): string {
  const text = fullCallText(call);
  return text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text;
}

export function describeCallForApproval(call: ToolCall): { detail: string; fullDetail?: string; deciderDetail: string } {
  const full = fullCallText(call);
  const detail = full.length > MAX_DESCRIPTION ? `${full.slice(0, MAX_DESCRIPTION - 1)}…` : full;
  let deciderDetail = full;
  if (full.length > MAX_DECIDER_DETAIL) {
    const elided = full.length - DECIDER_HEAD - DECIDER_TAIL;
    deciderDetail = `${full.slice(0, DECIDER_HEAD)}\n… (${elided} chars elided) …\n${full.slice(full.length - DECIDER_TAIL)}`;
  }
  return {
    detail,
    ...(full.length > MAX_DESCRIPTION ? { fullDetail: full } : {}),
    deciderDetail,
  };
}
