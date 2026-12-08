/**
 * The approval policy: one tool call in, a verdict out (run, block, or needs
 * approval). Pure apart from realpath and lstat lookups.
 */
import { lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { callPath, realish, type ToolCall } from "./call.ts";
import type { Rule, RuleSet } from "../config/rule-syntax.ts";
import { matchesCall, matchesPart, matchesPartStrict } from "./rules.ts";
import { analyzeCommand, normalizeCommand, stripWrappers, type CommandAnalysis } from "./shell.ts";

export type Tier = "read" | "write" | "exec";

export interface PolicyContext {
  workspace: string;
  /** rho's data dir: a working tree like the workspace, never "rho's config" even inside the config dir. */
  dataDir?: string;
  home: string;
  protectedFiles: readonly string[];
  rhoPid: number;
  /** The agent dir (writes under it outside skills/, mcp.json, and valid memory files ask once-only). */
  agentDir?: string;
  /** Scratch directories (`/tmp` and `$TMPDIR` when set): work there is not a risk reason by itself. */
  scratchDirs?: readonly string[];
  /** `$TMPDIR`'s value, for shell operands written as `$TMPDIR/…`. */
  tmpDir?: string;
  /** Whether an undo record can be taken for a path: a file within the snapshot limit, or one that does not exist. */
  canUndo?: (path: string) => boolean;
  /** Files under the agent dir that keep their ordinary treatment (the memory files). */
  agentExempt?: readonly string[];
  /** Directories under the agent dir whose direct unlinked `.md` files keep their ordinary treatment (memory notes). */
  agentExemptDirs?: readonly string[];
  /** pi's credential stores (piCredentialFiles): any read asks once-only. Never protectedFiles, whose directory is a config directory. */
  credentialFiles?: readonly string[];
  /** The owner's own `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and `RHO_CONFIG`, when set in rho's process. */
  ownerVars?: Readonly<Record<string, string>>;
  rules: RuleSet;
  /** Session grants and pre-grants: extra allow rules. */
  grants: readonly Rule[];
  /** Whether a cron entry named by id/prefix currently holds pre-grants (for `cron_edit` checks). */
  cronHasPreGrants?: (idOrPrefix: string) => boolean;
  /** Looks up an existing cron entry by id/prefix (for `cron_edit` job/pre-grant checks). */
  cronEntry?: (idOrPrefix: string) => {
    kind: "task" | "job" | "watch";
    body: string;
    preGrants?: readonly string[];
    gate?: { type: "mcp"; server: string; tool: string; args: Record<string, unknown> } | { type: "script"; script: string };
  } | undefined;
}

export type Verdict =
  | { kind: "run" }
  | { kind: "block"; why: string }
  | { kind: "approve"; reasons: string[]; onceOnly: boolean; alwaysRules: string[] };

/**
 * The files pi keeps credentials in, under its agent dir: `auth.json` (provider keys and OAuth logins),
 * `mcp-auth.json` (pi-mcp's OAuth tokens for MCP servers: pi-coding-agent's McpOAuthCredentialStore, a
 * FileAuthStorageBackend on `<agentDir>/mcp-auth.json`), and `models.json` (custom provider headers).
 */
export function piCredentialFiles(agentDir: string): string[] {
  return [join(agentDir, "auth.json"), join(agentDir, "mcp-auth.json"), join(agentDir, "models.json")];
}

const READ_TOOLS = new Set(["read", "ls", "grep", "find", "send_file", "speak", "transcribe", "web_search", "web_fetch", "a2a_send", "install", "cron_history", "cron_list", "watch_history", "skill_list", "mcp_list", "memory_search", "memory_status", "codemode", "tool_search", "subagent", "subagent_send", "update_plan"]);

/** The cron tools that create or change an entry: write tier, because pre-grants make an entry a way to mint standing allows. */
const CRON_WRITE_TOOLS = new Set(["cron_add", "cron_control", "cron_edit"]);

const atFile = (p: string) => join(realish(dirname(p)), basename(p));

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

/** Whether a path is a symbolic link (dangling or not), or a file that shares its content with another name. */
function linked(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isSymbolicLink() || (!st.isDirectory() && st.nlink > 1);
  } catch {
    return false;
  }
}

/** Whether `path` is `dir` or under it (both already resolved). */
function within(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}${sep}`);
}

function outsideWorkspace(path: string, workspace: string): boolean {
  const rel = relative(realish(workspace), realish(path));
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * The saved rule for a part: its first two words. A part whose first two words hold a glob character
 * (`*`, `?`, `[`) saves no rule at all: a rule cut before the glob (`Bash(find*)`) is as broad as `Bash(find **)`.
 */
function firstTwoWords(part: string): string | undefined {
  const words = part.split(/\s+/).filter(Boolean).slice(0, 2);
  if (words.length === 0 || words.some((w) => /[*?[]/.test(w))) return undefined;
  return `${words.join(" ")}*`;
}

/** Whether a search of `searched` could return a protected file's content, unless `glob` provably excludes it. */
function searchReaches(searched: string, file: string, glob: string | undefined): boolean {
  const rel = relative(realish(searched), realish(file));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
  // Only a plain positive glob (no braces, classes, negation or slashes) can provably exclude a file.
  if (glob !== undefined && /^[^/!{}[\]]+$/.test(glob)) {
    const re = new RegExp(`^${[...glob].map((ch) => (ch === "*" ? ".*" : ch === "?" ? "." : ch.replace(/[.+^${}()|\\]/g, "\\$&"))).join("")}$`);
    if (!re.test(basename(file))) return false;
  }
  return true;
}

export function evaluate(call: ToolCall, ctx: PolicyContext): Verdict {
  const env = { workspace: ctx.workspace, home: ctx.home };
  const server = mcpServer(call);
  const isBash = server === undefined && call.tool === "bash";
  const isWrite = server === undefined && (call.tool === "write" || call.tool === "edit");
  const path = server === undefined ? callPath(call, env) : undefined;
  let analysis: CommandAnalysis | undefined;
  if (isBash) {
    const command = typeof call.input.command === "string" ? call.input.command : "";
    analysis = analyzeCommand(command, { home: ctx.home, protectedFiles: ctx.protectedFiles, rhoPid: ctx.rhoPid, workspace: ctx.workspace, ...(ctx.dataDir ? { dataDir: ctx.dataDir } : {}), ...(ctx.agentDir ? { agentDir: ctx.agentDir } : {}), ...(ctx.agentExempt ? { agentExempt: ctx.agentExempt } : {}), ...(ctx.credentialFiles ? { credentialFiles: ctx.credentialFiles } : {}), ...(ctx.ownerVars ? { ownerVars: ctx.ownerVars } : {}), ...(ctx.scratchDirs ? { scratchDirs: ctx.scratchDirs } : {}), ...(ctx.tmpDir ? { tmpDir: ctx.tmpDir } : {}), resolvePath: realish });
  }
  const parts = analysis?.parts ?? [];
  // Allow rules (and grants) keep Call 3: an argument rule never matches a part with a substitution.
  const hits = (rules: readonly Rule[]): Rule | undefined =>
    rules.find((r) => (isBash ? parts.some((p) => matchesPart(r, p.text, p.substitution)) : matchesCall(r, call, env)));
  // Deny and ask rules match every part whatever it holds, and the commands nested in substitutions and
  // `sh -c` bodies as extra parts. On a syntax parse error, include the raw command text too so malformed syntax
  // cannot evade deny rules.
  const rawCommand = isBash && typeof call.input.command === "string" ? call.input.command : "";
  const strictTexts = [
    ...parts.map((p) => p.text),
    ...(analysis?.nested ?? []),
    ...(analysis?.parseError && rawCommand ? [stripWrappers(rawCommand), normalizeCommand(rawCommand)] : []),
  ];
  const strictHits = (rules: readonly Rule[]): Rule | undefined =>
    rules.find((r) => (isBash ? strictTexts.some((t) => matchesPartStrict(r, t)) : matchesCall(r, call, env)));

  // 1. Never run.
  if (analysis && analysis.never.length > 0) return { kind: "block", why: `${analysis.never[0]} is never allowed` };
  const denied = strictHits(ctx.rules.deny);
  if (denied) return { kind: "block", why: `it matches the deny rule ${denied.source}` };

  // 2. Always ask.
  const always: string[] = [...(analysis?.alwaysAsk ?? [])];
  if (analysis?.parseError) always.push("shell command has a syntax parse error");
  // Reading rho's own config or .env hands the agent every secret in it. The spec's hard limit is about
  // writing, but a read is the same exposure with none of the noise, so it asks too — for a read tool, not
  // for a write, whose reason is already the stronger one.
  if (!isBash && !isWrite && path !== undefined) {
    const real = realish(path);
    const secret = ctx.protectedFiles.find((f) => f === path || realish(f) === real);
    if (secret !== undefined) always.push(`reads rho's config (${basename(secret)})`);
  }
  // Credentials always ask to be read; writes under the agent dir outside skills/, mcp.json, and unlinked memory
  // files ask once-only (skills/ and mcp.json writes are ordinary outside-workspace writes).
  const unlinkedMemory = isWrite && path !== undefined && isUnlinkedMemoryFile(path, realish(path), ctx.agentExempt ?? [], ctx.agentExemptDirs);
  if (!isBash && path !== undefined) {
    const real = realish(path);
    // pi's credentials: every tool that can show the file's content (a plain write only replaces it, and asks anyway).
    if (call.tool !== "write" && (ctx.credentialFiles ?? []).some((f) => f === path || realish(f) === real)) always.push("reads pi's credentials");
    if (isWrite && ctx.agentDir !== undefined) {
      const skillsDir = join(ctx.agentDir, "skills");
      const mcpJson = join(ctx.agentDir, "mcp.json");
      const inside = (root: string) => within(path, resolve(root)) || within(real, realish(root));
      // mcp.json is matched by where its directory really is, never through a link escaping there.
      const inSkills = within(real, realish(skillsDir))
        && (!within(path, resolve(ctx.agentDir)) || within(path, resolve(skillsDir)))
        && !linked(resolve(skillsDir));
      const unlinkedMcp = atFile(mcpJson) === atFile(path) && real === atFile(path) && !linked(atFile(path));
      if (inside(ctx.agentDir) && !unlinkedMemory && !inSkills && !unlinkedMcp) always.push("writes rho's agent directory");
    }
  }
  // A process's environment holds every variable rho was started with, provider keys included.
  if (!isBash && !isWrite && path !== undefined) {
    const environ = /^\/proc\/[^/]+(?:\/task\/[^/]+)?\/environ$/;
    const procDir = /^\/proc(?:\/[^/]+(?:\/task(?:\/[^/]+)?)?)?$/;
    const spellings = [path, realish(path)];
    if (spellings.some((p) => environ.test(p)) || (call.tool === "grep" && spellings.some((p) => procDir.test(p)))) {
      always.push("reads a process environment");
    }
  }
  // grep, find and ls over a directory that holds a protected file would hand its content (or its name) over
  // as a search result, unless a glob provably leaves it out.
  if (!isBash && path !== undefined && (call.tool === "grep" || call.tool === "find" || call.tool === "ls")) {
    const glob = call.tool === "grep" ? call.input.glob : call.tool === "find" ? call.input.pattern : undefined;
    for (const f of ctx.protectedFiles) {
      if (searchReaches(path, f, typeof glob === "string" ? glob : undefined)) {
        const reason = `reads rho's config (${basename(f)})`;
        if (!always.includes(reason)) always.push(reason);
      }
    }
    if ((ctx.credentialFiles ?? []).some((f) => searchReaches(path, f, typeof glob === "string" ? glob : undefined)) && !always.includes("reads pi's credentials")) {
      always.push("reads pi's credentials");
    }
  }
  // A cron entry outlives the run that makes it. One with pre-grants is a standing allow, so it is once-only
  // (an "always" or session grant would approve later calls with other pre-grants) and the prompt lists them.
  // A cron job — and a watch with a script gate — runs a script on a schedule, so creating or editing one is
  // always once-only and names the script.
  const scriptGate = (gate: unknown): string | undefined => {
    if (typeof gate !== "object" || gate === null) return undefined;
    const g = gate as Record<string, unknown>;
    if (g.type === "script") return typeof g.script === "string" && g.script ? g.script : "(no script)";
    return undefined;
  };
  if (server === undefined && call.tool === "cron_add") {
    if (call.input.kind === "job") {
      const script = typeof call.input.body === "string" && call.input.body ? call.input.body : "(no script)";
      always.push(`runs a script on a schedule: ${script}`);
    } else if (call.input.kind === "watch") {
      const script = scriptGate(call.input.gate);
      if (script !== undefined) always.push(`runs a script on a schedule: ${script}`);
    }
    const grants = call.input.pre_grants;
    if (Array.isArray(grants) && grants.length > 0) {
      const list = grants.map((g) => (typeof g === "string" ? g : JSON.stringify(g))).join(", ");
      always.push(`creates a cron entry with pre-grants: ${list.length > 300 ? `${list.slice(0, 299)}…` : list}`);
    }
  }
  if (server === undefined && call.tool === "cron_edit") {
    const id = typeof call.input.id === "string" ? call.input.id : undefined;
    const existing = id !== undefined ? ctx.cronEntry?.(id) : undefined;
    if (existing?.kind === "job") {
      const script = typeof call.input.body === "string" && call.input.body ? call.input.body : existing.body;
      always.push(`runs a script on a schedule: ${script || "(no script)"}`);
    } else if (existing?.kind === "watch") {
      const script = scriptGate(call.input.gate) ?? (existing.gate?.type === "script" ? existing.gate.script : undefined);
      if (script !== undefined) always.push(`runs a script on a schedule: ${script}`);
    }
    const grants = call.input.pre_grants;
    const hasPreGrants = (existing?.preGrants?.length ?? 0) > 0 || (id !== undefined && Boolean(ctx.cronHasPreGrants?.(id)));
    if (Array.isArray(grants) && grants.length > 0) {
      const list = grants.map((g) => (typeof g === "string" ? g : JSON.stringify(g))).join(", ");
      always.push(`changes a cron entry with pre-grants: ${list.length > 300 ? `${list.slice(0, 299)}…` : list}`);
    } else if (hasPreGrants) {
      always.push("changes a cron entry that has pre-grants");
    }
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
  const asked = strictHits(ctx.rules.ask);
  if (asked) return { kind: "approve", reasons: [`it matches the ask rule ${asked.source}`], onceOnly: true, alwaysRules: [] };

  // 4. Built-in reasons.
  const reasons: string[] = [];
  if (isWrite && path !== undefined && !unlinkedMemory) {
    // A write or edit is undoable, and a scratch file is disposable; neither is a reason by itself.
    const real = realish(path);
    const scratch = (ctx.scratchDirs ?? []).some((d) => within(path, realish(d)) || within(real, realish(d)));
    if (!scratch && !ctx.canUndo?.(path) && outsideWorkspace(path, ctx.workspace)) reasons.push(`write outside the workspace: ${path}`);
  }
  if (isBash) for (const p of parts) reasons.push(...p.reasons);
  if (server === undefined && CRON_WRITE_TOOLS.has(call.tool)) reasons.push("creates or changes a cron entry");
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
    // A part with a substitution saves no rule (an argument rule never matches one); a part whose first two
    // words hold a glob character has none to offer. With no rule left, neither "always" nor "session" is offered.
    alwaysRules = [
      ...new Set(
        parts
          .filter((p) => p.reasons.length > 0 && !matched(p) && !p.substitution)
          .flatMap((p) => {
            const words = firstTwoWords(p.text);
            return words === undefined ? [] : [`Bash(${words})`];
          }),
      ),
    ];
  } else if (isWrite && path !== undefined) {
    alwaysRules = [`${call.tool === "write" ? "Write" : "Edit"}(${path})`];
  } else if (server !== undefined) {
    // The namespaced name, never the bare one: a bare `bash` would be an allow-all Bash rule.
    alwaysRules = [call.tool.startsWith("mcp__") ? call.tool : `mcp__${server}__${call.tool}`];
  } else alwaysRules = [call.tool];
  return { kind: "approve", reasons, onceOnly: false, alwaysRules };
}
