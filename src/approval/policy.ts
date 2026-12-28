/**
 * The rho v15 four-layer approval policy:
 *   Layer 0  Owner explicit overrides (`deny` blocks; `ask` bypasses the approval role)
 *   Layer 1A Critical guards (catastrophic; bypass Layer 2 Allowlist, never save alwaysRules)
 *   Layer 1B Normal guards (5 high-risk categories + write/edit to /etc or ~/.ssh)
 *   Layer 2  Allowlist (built-in safe exemptions + owner `allow` rules + grants)
 * Pure apart from realpath and lstat lookups.
 */
import { lstatSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { callPath, realish, type ToolCall } from "./call.ts";
import type { Rule, RuleSet } from "../config/rule-syntax.ts";
import { matchesCall, matchesPart, matchesPartStrict } from "./rules.ts";
import { analyzeCommand, type CommandAnalysis, type GuardedPart } from "./shell.ts";

export type Tier = "read" | "write" | "exec";

export interface PolicyContext {
  workspace: string;
  home: string;
  /** Scratch directories (`/tmp` and `$TMPDIR` when set): recursive deletes and local DBs there are allowlisted. */
  scratchDirs?: readonly string[];
  /** `$TMPDIR`'s value, for shell operands written as `$TMPDIR/…`. */
  tmpDir?: string;
  rules: RuleSet;
  /** Session grants and pre-grants: extra allow rules. */
  grants: readonly Rule[];
}

export type Verdict =
  | { kind: "run" }
  | { kind: "block"; why: string }
  | {
      kind: "review";
      reasons: string[];
      /** True for owner `ask` rules: skip Layer 3 role and prompt the owner directly. */
      bypassRole: boolean;
      /** True for Layer 1A Critical guards: bypassed Layer 2 allowlist, never saves alwaysRules. */
      critical: boolean;
      alwaysRules: string[];
    };

const READ_TOOLS = new Set([
  "read", "ls", "grep", "find", "send_file", "speak", "transcribe", "web_search", "web_fetch",
  "a2a_send", "install", "cron_history", "cron_list", "watch_history", "skill_list", "mcp_list",
  "memory_search", "memory_status", "codemode", "tool_search", "subagent", "subagent_send", "update_plan",
]);
const CRON_WRITE_TOOLS = new Set(["cron_add", "cron_control", "cron_edit"]);

const atFile = (p: string) => join(realish(dirname(p)), basename(p));

/** Whether a path is a symbolic link (dangling or not), or a file that shares its content with another name. */
function linked(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isSymbolicLink() || (!st.isDirectory() && st.nlink > 1);
  } catch {
    return false;
  }
}

/** Whether `path` (whose realish is `real`) directly names an unlinked file in `exempt` (memory files) or a direct unlinked `.md` child in `exemptDirs` (memory notes). */
export function isUnlinkedMemoryFile(
  path: string,
  real: string,
  exempt: readonly string[],
  exemptDirs?: readonly string[],
): boolean {
  const here = atFile(path);
  if (exempt.some((f) => {
    const target = atFile(f);
    return here === target && real === target && !linked(target);
  })) return true;
  if (!exemptDirs?.length || !here.endsWith(".md")) return false;
  return exemptDirs.some((d) => {
    const dir = realish(d);
    return dirname(here) === dir && here === real && !linked(d) && !linked(dir) && !linked(here);
  });
}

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
  if (call.tool === "write" || call.tool === "edit" || CRON_WRITE_TOOLS.has(call.tool)) return "write";
  if (call.tool === "bash") return "exec";
  return "unknown";
}

function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

function protectedWriteTarget(path: string, home: string): "/etc" | "~/.ssh" | undefined {
  const real = realish(path);
  const etcReal = realish("/etc");
  if (within(path, "/etc") || within(real, etcReal)) return "/etc";
  const ssh = resolve(home, ".ssh");
  const sshReal = realish(join(home, ".ssh"));
  if (within(path, ssh) || within(real, sshReal)) return "~/.ssh";
  return undefined;
}

// --- Narrow verb-aware alwaysRules generation ---

const DB_VERBS = new Set(["sqlite3", "psql", "mysql", "mariadb", "duckdb", "clickhouse-client", "sqlcmd"]);
const CONTAINER_VERBS = new Set(["docker", "podman", "nerdctl"]);
const CONTAINER_GROUPS = new Set(["container", "image", "volume", "network", "system", "builder", "buildx", "compose"]);
const POWER_VERBS = new Set(["shutdown", "reboot", "poweroff", "halt"]);

const isConcreteToken = (t: string): boolean =>
  t.length > 0 && !/[*?[$`]/.test(t) && t !== "&&" && t !== "||" && t !== ";";

const isGlobOrDynamic = (tokens: readonly string[]): boolean =>
  tokens.some((t) => /[*?[$`]/.test(t));

const WRAPPER_PREFIX_VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-R", "-r", "-t", "-T", "-U", "-D"]),
  doas: new Set(["-u", "-C"]),
  command: new Set([]),
  exec: new Set(["-a"]),
  builtin: new Set([]),
};

/** Find index of the effective verb token inside `tokens` (skipping leading `sudo`/`doas`/`command`/`exec`/`builtin`). */
function verbTokenIndex(tokens: string[]): number {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    const base = basename(t.replace(/^\\/, ""));
    const flags = WRAPPER_PREFIX_VALUE_FLAGS[base];
    if (!flags) break;
    i++;
    while (i < tokens.length) {
      const a = tokens[i]!;
      if (a === "--") { i++; break; }
      if (a.startsWith("-") && a.length > 1) {
        i++;
        if (!a.includes("=") && flags.has(a) && i < tokens.length) i++;
        continue;
      }
      break;
    }
  }
  return i;
}

function narrowBashRule(part: GuardedPart): string | undefined {
  if (part.substitution) return undefined;
  const tokens = part.text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return undefined;
  const vi = verbTokenIndex(tokens);
  if (vi >= tokens.length) return undefined;
  const prefix = tokens.slice(0, vi + 1); // includes wrappers like `sudo` plus the verb token
  const rest = tokens.slice(vi + 1);
  const verb = part.verb;

  let keep: string[] | undefined;

  if (verb === "systemctl") {
    // Include flags before subcommand, subcommand, and concrete unit name.
    const picked: string[] = [...prefix];
    let sub: string | undefined;
    let unit: string | undefined;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a.startsWith("-") && a.length > 1 && !sub) {
        picked.push(a);
        if (!a.includes("=") && (a === "-H" || a === "--host" || a === "-M" || a === "--machine") && i + 1 < rest.length) {
          picked.push(rest[++i]!);
        }
        continue;
      }
      if (!sub) { sub = a; picked.push(a); continue; }
      if (!unit) { unit = a; picked.push(a); break; }
    }
    if (sub && unit && isConcreteToken(unit)) keep = picked;
  } else if (verb === "service") {
    if (rest.length >= 2 && isConcreteToken(rest[0]!) && isConcreteToken(rest[1]!)) {
      keep = [...prefix, rest[0]!, rest[1]!];
    }
  } else if (CONTAINER_VERBS.has(verb)) {
    const picked: string[] = [...prefix];
    let sub: string | undefined;
    let nested: string | undefined;
    let target: string | undefined;
    const valueFlags = new Set(["-H", "--host", "-c", "--context", "--config", "-f", "--file", "-p", "--project-name"]);
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a.startsWith("-") && a.length > 1) {
        if (!sub) {
          picked.push(a);
          if (!a.includes("=") && valueFlags.has(a) && i + 1 < rest.length) picked.push(rest[++i]!);
          continue;
        }
        break;
      }
      if (!sub) { sub = a; picked.push(a); continue; }
      if (CONTAINER_GROUPS.has(sub) && !nested) { nested = a; picked.push(a); continue; }
      target = a;
      picked.push(a);
      break;
    }
    if (sub === "prune" || nested === "prune") {
      keep = picked;
    } else if (sub && (!CONTAINER_GROUPS.has(sub) || nested)) {
      if (!target || isConcreteToken(target)) keep = picked;
    }
  } else if (verb === "git") {
    const picked: string[] = [...prefix];
    const valueFlags = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);
    let sub: string | undefined;
    let extra = 0;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (!sub && a.startsWith("-") && a.length > 1) {
        picked.push(a);
        if (!a.includes("=") && valueFlags.has(a) && i + 1 < rest.length) picked.push(rest[++i]!);
        continue;
      }
      if (!sub) { sub = a; picked.push(a); continue; }
      if (sub === "push") {
        // Keep flags + remote + branch (never truncate `git push --force ...` to `git push*`).
        picked.push(a);
        extra++;
        if (extra >= 3) break;
      } else if (sub === "reset") {
        picked.push(a);
        if (a === "--hard") break;
      } else if (sub === "clean") {
        picked.push(a);
        if (a.startsWith("-") && (a.includes("f") || a === "--force")) break;
      } else {
        picked.push(a);
        extra++;
        if (extra >= 2) break;
      }
    }
    if (sub && picked.length > prefix.length) keep = picked;
  } else if (verb === "rm") {
    const picked: string[] = [...prefix];
    let hasTarget = false;
    for (const a of rest) {
      picked.push(a);
      if (a.startsWith("-") && a.length > 1) continue;
      hasTarget = true;
      break;
    }
    if (hasTarget && isConcreteToken(picked[picked.length - 1]!)) keep = picked;
  } else if (verb === "find") {
    // Require a concrete root path before flags; keep through `-delete` or first `-exec`.
    const first = rest[0];
    if (first && !first.startsWith("-") && isConcreteToken(first)) {
      const picked: string[] = [...prefix, first];
      for (let i = 1; i < rest.length && picked.length < prefix.length + 4; i++) {
        picked.push(rest[i]!);
        if (rest[i] === "-delete") break;
      }
      keep = picked;
    }
  } else if (verb === "xargs") {
    // xargs receives dynamic targets from stdin; never offer a broad rule.
    return undefined;
  } else if (verb === "kill") {
    // PIDs are ephemeral; never save an "Always allow" rule for `kill <pid>`.
    return undefined;
  } else if (verb === "pkill" || verb === "killall") {
    const picked: string[] = [...prefix];
    let hasTarget = false;
    for (const a of rest) {
      picked.push(a);
      if (a.startsWith("-") && a.length > 1) continue;
      hasTarget = true;
      break;
    }
    if (hasTarget && isConcreteToken(picked[picked.length - 1]!)) keep = picked;
  } else if (DB_VERBS.has(verb)) {
    const sqlFlags = new Set(["-c", "-e", "-Q", "-cmd", "--command", "--execute", "--query"]);
    const dbFlags = new Set(["-d", "-D", "--dbname", "--database"]);
    const otherValueFlags = new Set(["-U", "-u", "-h", "-p", "-P", "-f", "-F", "-S", "-w", "--user", "--username", "--host", "--port", "--file"]);
    const picked: string[] = [...prefix];
    let hasDb = false;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      const eq = a.indexOf("=");
      const key = eq > 0 ? a.slice(0, eq) : a;
      if (sqlFlags.has(key)) break;
      if (dbFlags.has(key)) {
        if (eq > 0) {
          picked.push(a);
          hasDb = isConcreteToken(a.slice(eq + 1));
          break;
        }
        if (i + 1 < rest.length) {
          picked.push(a, rest[i + 1]!);
          hasDb = isConcreteToken(rest[i + 1]!);
          break;
        }
      }
      if (a.startsWith("-") && a.length > 1) {
        picked.push(a);
        if (eq < 0 && otherValueFlags.has(a) && i + 1 < rest.length) picked.push(rest[++i]!);
        continue;
      }
      picked.push(a);
      hasDb = isConcreteToken(a);
      break;
    }
    if (hasDb) keep = picked;
  } else if (POWER_VERBS.has(verb)) {
    keep = [...prefix];
  } else if (verb === "init" && (rest[0] === "0" || rest[0] === "6")) {
    keep = [...prefix, rest[0]!];
  } else if (verb === "chmod") {
    const picked: string[] = [...prefix];
    let pos = 0;
    for (const a of rest) {
      picked.push(a);
      if (a.startsWith("-") && a.length > 1) continue;
      pos++;
      if (pos >= 2) break;
    }
    if (pos >= 2 && isConcreteToken(picked[picked.length - 1]!)) keep = picked;
  }

  if (!keep || keep.length === 0 || isGlobOrDynamic(keep)) return undefined;
  return `Bash(${keep.join(" ")}*)`;
}

/** Build narrow verb-aware `alwaysRules` for unwaived Layer 1B guarded parts or write/edit calls. */
export function suggestAlwaysRules(parts: GuardedPart[], call: ToolCall, path?: string): string[] {
  const server = mcpServer(call);
  if (server === undefined && call.tool === "bash") {
    return [
      ...new Set(
        parts
          .filter((p) => p.reasons.length > 0 && !p.builtInAllowed && !p.substitution)
          .flatMap((p) => {
            const rule = narrowBashRule(p);
            return rule === undefined ? [] : [rule];
          }),
      ),
    ];
  }
  if (server === undefined && (call.tool === "write" || call.tool === "edit") && path !== undefined) {
    return [`${call.tool === "write" ? "Write" : "Edit"}(${path})`];
  }
  return [];
}

/** Evaluate a single tool call through Layer 0 → Layer 1A → Layer 1B → Layer 2. */
export function evaluate(call: ToolCall, ctx: PolicyContext): Verdict {
  const env = { workspace: ctx.workspace, home: ctx.home };
  const server = mcpServer(call);
  const isBash = server === undefined && call.tool === "bash";
  const isWrite = server === undefined && (call.tool === "write" || call.tool === "edit");
  const path = server === undefined ? callPath(call, env) : undefined;

  let analysis: CommandAnalysis | undefined;
  if (isBash) {
    const command = typeof call.input.command === "string" ? call.input.command : "";
    analysis = analyzeCommand(command, {
      home: ctx.home,
      workspace: ctx.workspace,
      ...(ctx.scratchDirs ? { scratchDirs: ctx.scratchDirs } : {}),
      ...(ctx.tmpDir ? { tmpDir: ctx.tmpDir } : {}),
      resolvePath: realish,
    });
  }
  const parts = analysis?.parts ?? [];
  const strictTexts = [...parts.map((p) => p.text), ...(analysis?.nested ?? [])];
  const strictHits = (rules: readonly Rule[]): Rule | undefined =>
    rules.find((r) => (isBash ? strictTexts.some((t) => matchesPartStrict(r, t)) : matchesCall(r, call, env)));

  // Layer 0: Owner explicit overrides (`deny` blocks; `ask` skips Layer 3 role).
  const denied = strictHits(ctx.rules.deny);
  if (denied) return { kind: "block", why: `it matches the deny rule ${denied.source}` };
  const asked = strictHits(ctx.rules.ask);
  if (asked) {
    return {
      kind: "review",
      reasons: [`it matches the ask rule ${asked.source}`],
      bypassRole: true,
      critical: false,
      alwaysRules: [],
    };
  }

  // Layer 1A: Critical guards (bypass Layer 2 Allowlist completely; never save alwaysRules).
  if (analysis && analysis.critical.length > 0) {
    return {
      kind: "review",
      reasons: analysis.critical,
      bypassRole: false,
      critical: true,
      alwaysRules: [],
    };
  }

  // Layer 1B: Normal guards + Layer 2: Allowlist (built-in exemptions + owner allow rules + grants).
  const allows = [...ctx.rules.allow, ...ctx.grants];
  if (isBash) {
    const guarded = parts.filter((p) => p.reasons.length > 0);
    if (guarded.length === 0) return { kind: "run" };
    const unwaived = guarded.filter(
      (p) => !p.builtInAllowed && !allows.some((r) => matchesPart(r, p.text, p.substitution)),
    );
    if (unwaived.length === 0) return { kind: "run" };
    const reasons = [...new Set(unwaived.flatMap((p) => p.reasons))];
    return {
      kind: "review",
      reasons,
      bypassRole: false,
      critical: false,
      alwaysRules: suggestAlwaysRules(unwaived, call),
    };
  }

  if (isWrite && path !== undefined) {
    const prot = protectedWriteTarget(path, ctx.home);
    if (prot === undefined) return { kind: "run" };
    if (allows.some((r) => matchesCall(r, call, env))) return { kind: "run" };
    return {
      kind: "review",
      reasons: [`writes into ${prot}`],
      bypassRole: false,
      critical: false,
      alwaysRules: suggestAlwaysRules([], call, path),
    };
  }

  // Default allow: everything else runs immediately.
  return { kind: "run" };
}
