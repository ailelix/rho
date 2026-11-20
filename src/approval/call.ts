import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export interface ToolCall {
  tool: string; // pi's tool name: "bash", "write", "mcp__gmail__send_email", …
  input: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean };
  namespace?: string; // pi's namespace name, e.g. "mcp__gmail"
}

/** Symlinks resolved on the deepest existing ancestor; the remaining segments are re-appended. */
export function realish(p: string): string {
  const rest: string[] = [];
  let cur = resolve(p);
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return join(cur, ...rest);
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

export interface PathEnv { workspace: string; home: string }

/** Mirrors pi's resolveToCwd: strips a leading "@", expands "~", resolves relative paths against the workspace. */
export function resolveToolPath(raw: string, env: PathEnv): string {
  let p = raw.startsWith("@") ? raw.slice(1) : raw;
  if (p === "~") p = env.home;
  else if (p.startsWith("~/")) p = join(env.home, p.slice(2));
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

export function describeCall(call: ToolCall): string {
  let text: string;
  if (call.tool === "bash" && typeof call.input.command === "string") text = call.input.command;
  else if ((call.tool === "write" || call.tool === "edit") && typeof call.input.path === "string") text = call.input.path;
  else text = JSON.stringify(call.input) ?? "";
  return text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text;
}
