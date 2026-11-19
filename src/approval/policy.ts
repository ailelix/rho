/**
 * The approval policy: one tool call in, a verdict out (run, block, or needs
 * approval). Pure apart from realpath lookups.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { callPath, type ToolCall } from "./call.ts";
import { matchesCall, matchesPart, type Rule, type RuleSet } from "./rules.ts";
import { analyzeCommand, type CommandAnalysis } from "./shell.ts";

export type Tier = "read" | "write" | "exec";

export interface PolicyContext {
  workspace: string;
  home: string;
  protectedFiles: readonly string[];
  rhoPid: number;
  trustedMcp: readonly string[];
  /** config.toml's lists merged with rules.toml's. */
  rules: RuleSet;
  /** Session grants and pre-grants: extra allow rules. */
  grants: readonly Rule[];
}

export type Verdict =
  | { kind: "run" }
  | { kind: "block"; why: string }
  | { kind: "approve"; reasons: string[]; onceOnly: boolean; alwaysRules: string[] };

const READ_TOOLS = new Set(["read", "ls", "grep", "find", "send_file", "cron_history", "cron_list", "memory_recall", "memory_status", "codemode", "tool_search"]);

/** From the namespace "mcp__<s>", else from the tool name "mcp__<s>__<tool>". */
export function mcpServer(call: ToolCall): string | undefined {
  if (call.namespace?.startsWith("mcp__") && call.namespace.length > 5) return call.namespace.slice(5);
  const m = /^mcp__(.+?)__/.exec(call.tool);
  return m?.[1];
}

export function tierOf(call: ToolCall): Tier | "unknown" {
  if (call.annotations?.readOnlyHint === true) return "read";
  if (mcpServer(call) !== undefined) return "write";
  if (READ_TOOLS.has(call.tool)) return "read";
  if (call.tool === "write" || call.tool === "edit") return "write";
  if (call.tool === "bash") return "exec";
  return "unknown";
}

/** Symlinks resolved on the deepest existing ancestor; the remaining segments are re-appended. */
function realish(p: string): string {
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

function outsideWorkspace(path: string, workspace: string): boolean {
  const rel = relative(realish(workspace), realish(path));
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

const firstTwoWords = (part: string) => `${part.split(/\s+/).filter(Boolean).slice(0, 2).join(" ")}*`;

export function evaluate(call: ToolCall, ctx: PolicyContext): Verdict {
  const env = { workspace: ctx.workspace, home: ctx.home };
  const server = mcpServer(call);
  const isBash = server === undefined && call.tool === "bash";
  const isWrite = server === undefined && (call.tool === "write" || call.tool === "edit");
  const path = callPath(call, env);
  let analysis: CommandAnalysis | undefined;
  if (isBash) {
    const command = typeof call.input.command === "string" ? call.input.command : "";
    analysis = analyzeCommand(command, { home: ctx.home, protectedFiles: ctx.protectedFiles, rhoPid: ctx.rhoPid });
  }
  const parts = analysis?.parts ?? [];
  const hits = (rules: readonly Rule[]): Rule | undefined =>
    rules.find((r) => (isBash ? parts.some((p) => matchesPart(r, p.text, p.substitution)) : matchesCall(r, call, env)));

  // 1. Never run.
  if (analysis && analysis.never.length > 0) return { kind: "block", why: `${analysis.never[0]} is never allowed` };
  const denied = hits(ctx.rules.deny);
  if (denied) return { kind: "block", why: `it matches the deny rule ${denied.source}` };

  // 2. Always ask.
  const always: string[] = [...(analysis?.alwaysAsk ?? [])];
  // Reading rho's own config or .env hands the agent every secret in it. The spec's hard limit is about
  // writing, but a read is the same exposure with none of the noise, so it asks too — for a read tool, not
  // for a write, whose reason is already the stronger one.
  if (!isBash && !isWrite && path !== undefined) {
    const real = realish(path);
    const secret = ctx.protectedFiles.find((f) => f === path || realish(f) === real);
    if (secret !== undefined) always.push(`reads rho's config (${basename(secret)})`);
  }
  // A write or edit with no path cannot be placed, so it can be neither allowed by rule nor proven harmless.
  if (isWrite && path === undefined) always.push("a write or edit with no path");
  if (isWrite && path !== undefined) {
    const real = realish(path);
    const config = ctx.protectedFiles.find((f) => f === path || realish(f) === real);
    const ssh = [resolve(ctx.home, ".ssh"), realish(join(ctx.home, ".ssh"))];
    if (config !== undefined) always.push(`writes rho's config (${basename(config)})`);
    else if (ssh.some((d) => path === d || path.startsWith(`${d}/`) || real === d || real.startsWith(`${d}/`))) always.push("writes ~/.ssh");
  }
  if (always.length > 0) return { kind: "approve", reasons: always, onceOnly: true, alwaysRules: [] };

  // 3. The owner's ask rules.
  const asked = hits(ctx.rules.ask);
  if (asked) return { kind: "approve", reasons: [`it matches the ask rule ${asked.source}`], onceOnly: true, alwaysRules: [] };

  // 4. Built-in reasons.
  const reasons: string[] = [];
  if (isWrite && path !== undefined && outsideWorkspace(path, ctx.workspace)) reasons.push(`write outside the workspace: ${path}`);
  if (isBash) for (const p of parts) reasons.push(...p.reasons);
  if (server !== undefined && call.annotations?.readOnlyHint !== true && !ctx.trustedMcp.includes(server)) {
    reasons.push(`MCP call that may change things (server ${server})`);
  }
  if (tierOf(call) === "unknown") reasons.push(`unknown tool ${call.tool}`);
  if (reasons.length === 0) return { kind: "run" };

  // 5. Allow rules and grants.
  const allows = [...ctx.rules.allow, ...ctx.grants];
  const matched = (p: { text: string; substitution: boolean }) => allows.some((r) => matchesPart(r, p.text, p.substitution));
  if (isBash) {
    if (parts.filter((p) => p.reasons.length > 0).every(matched)) return { kind: "run" };
  } else if (hits(allows)) return { kind: "run" };

  // 6. Otherwise approve.
  let alwaysRules: string[];
  if (isBash) {
    alwaysRules = [...new Set(parts.filter((p) => p.reasons.length > 0 && !matched(p)).map((p) => `Bash(${firstTwoWords(p.text)})`))];
  } else if (isWrite && path !== undefined) {
    alwaysRules = [`${call.tool === "write" ? "Write" : "Edit"}(${path})`];
  } else alwaysRules = [call.tool];
  return { kind: "approve", reasons, onceOnly: false, alwaysRules };
}
