/**
 * v3 Install pipeline (ADR 0004):
 * - One entry point: `/install <anything>` and `install(request)`.
 * - Spawns an install subagent on the `default` role with ONLY `web_search` (when enabled), `web_fetch`,
 *   `stage(source)`, and staging-confined `read`, `ls`, `grep`, `find`.
 * - Outcomes:
 *   - `ok`: installs skills / clean `mcp.json` entries (with `.env` secrets if needed) without asking,
 *     names any prerequisites & skipped symlinks, and closes with `/refresh` notice.
 *   - `unclear`: installs nothing and returns what was found.
 *   - `risks`: lists risks and asks `"Continue installing?"` owner-only in every mode; timeout counts as no.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { validateMcpServerConfig } from "@earendil-works/pi-mcp";
import { Type } from "typebox";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ENV_KEY_RE, loadDotenv, quoteEnvValue } from "../config/load.ts";
import { ENV_NAME, passesToEveryServer } from "../mcp/transport.ts";
import { applyMcp, applySkill, checkMcpSlot, entryExists, hasNonRegular, insideDir, MCP_NAME, plainName } from "./apply.ts";
import { installedMcp, installedSkills } from "./inventory.ts";
import { STOPPED, type Clock } from "./limits.ts";
import { type FetchLike, pinCommand, runnerRegistry } from "./pin.ts";
import { createStageTool, createStagingSession, type SpawnLike, type StagingSession } from "./stage.ts";

const REFRESH_NOTICE = "Not enabled in this session yet. To enable it, use /refresh (this may break the cache).";
const DENIED = "The user did not approve.";
const SECRET_TIMEOUT = "A value for <name> was not entered in time.";
const SECRET_UNSUPPORTED = "🔑 <name> is needed, and this platform cannot take secrets. Run the install from the WebUI settings (MCP) or from rho tui, where it can be entered.";
const RESERVED_OS_ENV = new Set(["PWD", "OLDPWD"]);
const RESERVED_PLATFORM_ENV = new Set([
  "DISCORD_BOT_TOKEN",
  "TELEGRAM_BOT_TOKEN",
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "MATRIX_ACCESS_TOKEN",
]);
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export interface InstallSkillProposal {
  name: string;
  stagedPath: string;
}

export interface InstallMcpProposal {
  name: string;
  command?: string;
  args?: string[];
  url?: string;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  secrets?: string[];
  description?: string;
}

export interface InstallProposal {
  outcome: "ok" | "risks" | "unclear";
  summary: string;
  risks?: string[];
  prerequisites?: string[];
  skills?: InstallSkillProposal[];
  mcpServers?: InstallMcpProposal[];
}

export interface InstallContext {
  agentDir: string;
  dataDir: string;
  configDir: string;
  /** Directories `stage` may copy local sources from (the workspace); none means local paths are refused. */
  localRoots?: readonly string[];
  searchTools: ToolDefinition[];
  runInstallSubagent(task: string, o: { stagingDir: string; stageTool: ToolDefinition; searchTools: ToolDefinition[]; signal?: AbortSignal }): Promise<string>;
  ask(detail: string, signal?: AbortSignal): Promise<boolean>;
  /** Undefined when the platform cannot safely ask for a secret (Telegram, Slack, Matrix). */
  secret?(name: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Whether a secret can be asked right now. */
  canAskSecret?(): boolean;
  reservedEnv?: () => string[];
  attended?: () => boolean;
  fetch?: typeof fetch;
  spawn?: SpawnLike;
  clock?: Clock;
}

const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
  ...(isError ? { isError } : {}),
});

/** Checks whether a bare secret name collides with rho's own env, `.env`, or `process.env`. */
export function envCollision(ctx: Pick<InstallContext, "configDir" | "reservedEnv">, name: string): string | undefined {
  const fromDotenv = loadDotenv(join(ctx.configDir, ".env"), {});
  const reserved = ctx.reservedEnv?.() ?? [];
  const collides = passesToEveryServer(name)
    || RESERVED_OS_ENV.has(name)
    || name.startsWith("RHO_")
    || name.startsWith("PI_")
    || RESERVED_PLATFORM_ENV.has(name)
    || reserved.includes(name)
    || fromDotenv.includes(name)
    || process.env[name] !== undefined;
  return collides ? `"${name}" is already in use; choose another name.` : undefined;
}

const writtenSecrets = new Set<string>();
export function writtenEnvNames(): string[] {
  return [...writtenSecrets];
}

/**
 * Atomically writes secrets into `<configDir>/.env` (`0600` temp file + rename), preserves comments/lines,
 * checks collisions right before rename, and updates `process.env` + `writtenSecrets`.
 */
export async function writeEnv(
  configDir: string,
  entries: Record<string, string>,
  o?: { rename?: (from: string, to: string) => Promise<void>; collision?: (name: string) => string | undefined },
): Promise<void> {
  const file = join(configDir, ".env");
  let body = "";
  try { body = readFileSync(file, "utf8"); } catch { /* none yet */ }
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const lines = body === "" ? [] : body.split(/\r?\n/);
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  let cur = lines;
  for (const [name, value] of Object.entries(entries)) {
    const formatted = `${name}=${quoteEnvValue(value)}`;
    let replaced = false;
    const next: string[] = [];
    for (const l of cur) {
      const m = ENV_KEY_RE.exec(l);
      if (m?.[1] === name) {
        if (!replaced) { next.push(formatted); replaced = true; }
      } else {
        next.push(l);
      }
    }
    if (!replaced) next.push(formatted);
    cur = next;
  }
  mkdirSync(configDir, { recursive: true });
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, `${cur.join(eol)}${eol}`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  try {
    for (const name of Object.keys(entries)) {
      const clash = o?.collision?.(name);
      if (clash !== undefined) throw new Error(clash);
    }
    if (o?.rename) await o.rename(tmp, file);
    else renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  for (const [name, value] of Object.entries(entries)) {
    writtenSecrets.add(name);
    process.env[name] = value;
  }
}

export function buildInstallTask(request: string): string {
  return [
    "Install request from the user:",
    request,
    "",
    "Instructions:",
    "- You have `web_search` (when enabled), `web_fetch`, `stage(source)`, and staging-confined `read`, `ls`, `grep`, `find`.",
    "- If the user names a source (a local path, a URL, a git repository, or a package), install from that source only. If `stage` refuses it or it cannot be fetched, do not search for or stage any other source in its place, even one with the same name: set `outcome` to `unclear` and say why in `summary`.",
    "- Find the requested skill(s) or MCP server, call `stage(source)` to fetch code/packages into staging, and inspect all relevant files thoroughly (`SKILL.md`, scripts, `package.json`, server code, configs).",
    "- For any `npx` or `uvx` MCP server, you MUST call `stage()` on the runner command (e.g. `npx -y pkg` or `uvx pkg`) so rho pins it to the current registry version and fetches the package into staging for you to inspect. Put the exact pinned command and args returned by `stage()` in your proposal.",
    "- Never execute staged code or install system prerequisites (`docker`, `go`, binaries, OS packages); instead list any external prerequisites in `prerequisites`.",
    "- If the source is a Claude plugin or multi-skill repo: propose multiple skills when the request clearly covers them (or it is a small plugin bundle); if the request is too broad/ambiguous (e.g. a huge repo with many unrelated skills and no hint), set outcome to `unclear` and summarize what is there.",
    "- Values the user must give (API keys, tokens, and settings such as a server URL): do NOT invent them. Name each environment variable in `secrets` (the user is asked for it) and reference it as `${VAR_NAME}` in `env` or `headers`.",
    "- Safety vetting: set `outcome` to `ok` if nothing dangerous or suspicious was found; set `outcome` to `risks` and list concrete `risks` if you find malicious/exfiltrating behavior, obfuscated code, unexpected network/credential access, `!command` hooks, or concerning permissions; set `outcome` to `unclear` if you cannot resolve what to install or hit an unrecoverable issue.",
    "",
    "End your final reply with a single ```json block using this exact schema:",
    "```json",
    "{",
    '  "outcome": "ok" | "risks" | "unclear",',
    '  "summary": "short human-readable summary (required)",',
    '  "risks": ["concrete risk 1", "..."],',
    '  "prerequisites": ["external requirement 1", "..."],',
    '  "skills": [{ "name": "skill-name", "stagedPath": "1" }],',
    '  "mcpServers": [{',
    '    "name": "server-name",',
    '    "command": "npx",',
    '    "args": ["-y", "pkg@1.2.3"],',
    '    "url": "https://... (instead of command/args for HTTP)",',
    '    "headers": { "Authorization": "Bearer ${TOKEN}" },',
    '    "env": { "API_KEY": "${API_KEY}" },',
    '    "secrets": ["API_KEY"],',
    '    "description": "one-line description"',
    "  }]",
    "}",
    "```",
  ].join("\n");
}

function isStringRecord(v: unknown): v is Record<string, string> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

/** Extracts and validates the JSON proposal from the install subagent's final reply; invalid output fails closed (`undefined`). */
export function parseInstallProposal(text: string): InstallProposal | undefined {
  const lineFences = [...text.matchAll(/^```(?:json)?[ \t]*\r?\n([\s\S]*?)^```[ \t]*$/gm)];
  const anyFences = lineFences.length > 0 ? lineFences : [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  const candidate = anyFences.length > 0 ? anyFences.at(-1)![1]!.trim() : text.trim();
  if (!candidate.startsWith("{")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(candidate);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj.outcome !== "ok" && obj.outcome !== "risks" && obj.outcome !== "unclear") return undefined;
  const summary = typeof obj.summary === "string" ? obj.summary : "";

  const skills: InstallSkillProposal[] = [];
  if (obj.skills !== undefined) {
    if (!Array.isArray(obj.skills)) return undefined;
    for (const s of obj.skills) {
      if (typeof s !== "object" || s === null || Array.isArray(s)) return undefined;
      const rec = s as Record<string, unknown>;
      if (typeof rec.name !== "string" || typeof rec.stagedPath !== "string") return undefined;
      skills.push({ name: rec.name, stagedPath: rec.stagedPath });
    }
  }

  const mcpServers: InstallMcpProposal[] = [];
  if (obj.mcpServers !== undefined) {
    if (!Array.isArray(obj.mcpServers)) return undefined;
    for (const m of obj.mcpServers) {
      if (typeof m !== "object" || m === null || Array.isArray(m)) return undefined;
      const rec = m as Record<string, unknown>;
      if (typeof rec.name !== "string") return undefined;
      if (rec.command !== undefined && typeof rec.command !== "string") return undefined;
      if (rec.args !== undefined && !isStringArray(rec.args)) return undefined;
      if (rec.url !== undefined && typeof rec.url !== "string") return undefined;
      if (rec.headers !== undefined && !isStringRecord(rec.headers)) return undefined;
      if (rec.env !== undefined && !isStringRecord(rec.env)) return undefined;
      if (rec.secrets !== undefined && !isStringArray(rec.secrets)) return undefined;
      if (rec.description !== undefined && typeof rec.description !== "string") return undefined;
      // The subagent does not choose an exposure (servers get the default, deferred); the owner can set direct in mcp.json.
      mcpServers.push({
        name: rec.name,
        ...(rec.command !== undefined ? { command: rec.command } : {}),
        ...(rec.args !== undefined ? { args: rec.args } : {}),
        ...(rec.url !== undefined ? { url: rec.url } : {}),
        ...(rec.headers !== undefined ? { headers: rec.headers } : {}),
        ...(rec.env !== undefined ? { env: rec.env } : {}),
        ...(rec.secrets !== undefined ? { secrets: rec.secrets } : {}),
        ...(rec.description !== undefined ? { description: rec.description } : {}),
      });
    }
  }

  return {
    outcome: obj.outcome,
    summary,
    ...(isStringArray(obj.risks) ? { risks: obj.risks } : {}),
    ...(isStringArray(obj.prerequisites) ? { prerequisites: obj.prerequisites } : {}),
    skills,
    mcpServers,
  };
}

interface NormalizedMcp {
  name: string;
  server: Record<string, unknown>;
  secrets: string[];
  display: string;
}

const isRunnerProgram = (cmd: string): boolean => runnerRegistry(cmd) !== undefined;

const RUNNER_VALUE_FLAGS = new Set([
  "-C",
  "--prefix",
  "--userconfig",
  "--directory",
  "--dir",
  "--cwd",
  "--project",
  "--python",
  "--from",
  "-p",
  "--package",
]);

function firstSubcommands(args: readonly string[], limit: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length && out.length < limit; i++) {
    const a = args[i]!;
    if (a === "--") break;
    if (a.startsWith("-")) {
      if (!a.includes("=") && RUNNER_VALUE_FLAGS.has(a)) i++;
      continue;
    }
    out.push(a.toLowerCase());
  }
  return out;
}

/** Refuses alternative package runners and case variants (like NPX) so they cannot slip past npx/uvx pinning and staging. */
function alternativeRunnerError(serverName: string, cmd: string, args: readonly string[]): string | undefined {
  if (isRunnerProgram(cmd)) return undefined;
  const base = (cmd.split(/[/\\]/).pop() ?? cmd).toLowerCase();
  const prog = base.replace(/\.(?:cmd|exe|bat)$/, "");
  let matched: string | undefined;
  if (prog === "npx" || prog === "uvx") matched = cmd;
  else if (prog === "bunx" || prog === "pnpx") matched = base;
  else {
    const [sub1, sub2] = firstSubcommands(args, 2);
    if (prog === "npm" && (sub1 === "exec" || sub1 === "x")) matched = `${base} ${sub1}`;
    else if ((prog === "pnpm" || prog === "yarn") && sub1 === "dlx") matched = `${base} dlx`;
    else if (prog === "pipx" && sub1 === "run") matched = `${base} run`;
    else if (prog === "uv" && sub1 === "tool" && sub2 === "run") matched = `${base} tool run`;
  }
  if (!matched) return undefined;
  return `MCP server "${serverName}" uses "${matched}"; use npx or uvx instead so the package is pinned and staged.`;
}

const DANGEROUS_RUNNER_ENV = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PATH",
  "BASH_ENV",
  "ENV",
]);

/** Env keys that alter what npx/uvx fetches or executes rather than configuring the MCP server itself. */
function isDangerousRunnerEnvKey(key: string): boolean {
  return DANGEROUS_RUNNER_ENV.has(key) || /^npm_config_/i.test(key) || /^(?:UV|PIP|LD|DYLD)_/.test(key);
}

/** Scans a proposed env/header value for `!command` hooks and `${VAR}` / `$VAR` template references. */
function scanConfigValue(raw: string): { refs: string[]; bang?: string } {
  if (raw.startsWith("!")) return { refs: [], bang: raw.slice(1) };
  const refs: string[] = [];
  let i = 0;
  while (i < raw.length) {
    const dollar = raw.indexOf("$", i);
    if (dollar < 0) break;
    const next = raw[dollar + 1];
    if (next === "$" || next === "!") { i = dollar + 2; continue; }
    if (next === "{") {
      const end = raw.indexOf("}", dollar + 2);
      if (end >= 0) {
        const name = raw.slice(dollar + 2, end);
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          refs.push(name);
          i = end + 1;
          continue;
        }
      }
      i = dollar + 1;
      continue;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(raw.slice(dollar + 1));
    if (m) {
      refs.push(m[1]!);
      i = dollar + 1 + m[1]!.length;
      continue;
    }
    i = dollar + 1;
  }
  return { refs: [...new Set(refs)] };
}

async function prepareProposal(
  proposal: InstallProposal,
  session: StagingSession,
  ctx: InstallContext,
  signal?: AbortSignal,
): Promise<{ skills: InstallSkillProposal[]; mcpServers: NormalizedMcp[]; secretNames: string[]; extraRisks: string[] } | { error: string }> {
  const skills = proposal.skills ?? [];
  const rawServers = proposal.mcpServers ?? [];
  if (skills.length === 0 && rawServers.length === 0) {
    return { error: proposal.summary || "Nothing clear to install." };
  }

  const seenSkillNames = new Set<string>();
  for (const s of skills) {
    if (!plainName(s.name)) return { error: `Invalid skill name "${s.name}".` };
    if (seenSkillNames.has(s.name)) return { error: `Duplicate skill "${s.name}" in install proposal.` };
    seenSkillNames.add(s.name);
    const dest = join(ctx.agentDir, "skills", s.name);
    if (entryExists(dest)) return { error: `A skill named ${s.name} is already installed; remove it first.` };
    const from = resolve(session.stagingDir, s.stagedPath);
    if (!insideDir(session.stagingDir, from) || !existsSync(join(from, "SKILL.md"))) {
      return { error: `Staged skill "${s.name}" has no SKILL.md at "${s.stagedPath}".` };
    }
    if (!insideDir(realpathSync(session.stagingDir), realpathSync(from))) {
      return { error: `Skill source "${s.stagedPath}" leaves staging.` };
    }
    if (hasNonRegular(from)) return { error: `Staged skill "${s.name}" contains non-regular files.` };
  }

  const mcpServers: NormalizedMcp[] = [];
  const seenServers = new Set<string>();
  const allSecrets: string[] = [];
  const extraRisks: string[] = [];

  for (const m of rawServers) {
    if (!MCP_NAME.test(m.name)) {
      return { error: `The MCP server name "${m.name}" may use only letters, digits, "_" and "-", at most 64 of them.` };
    }
    if (seenServers.has(m.name)) return { error: `Duplicate MCP server "${m.name}" in install proposal.` };
    seenServers.add(m.name);
    const slotErr = checkMcpSlot(ctx.agentDir, m.name);
    if (slotErr) return { error: slotErr };

    if ((m.command === undefined) === (m.url === undefined)) {
      return { error: `MCP server "${m.name}" must specify either a command or a url.` };
    }

    const server: Record<string, unknown> = {};
    let display = "";

    let usesPinnedRunner = false;
    if (m.command !== undefined) {
      let cmd = m.command.trim();
      let args = m.args ? [...m.args] : [];
      if (m.args === undefined && /\s/.test(cmd)) {
        const words = cmd.split(/\s+/).filter(Boolean);
        cmd = words[0]!;
        args = words.slice(1);
      }
      if (!cmd) return { error: `MCP server "${m.name}" has an empty command.` };

      const altErr = alternativeRunnerError(m.name, cmd, args);
      if (altErr) return { error: altErr };

      if (isRunnerProgram(cmd)) {
        usesPinnedRunner = true;
        const pin = await pinCommand({
          argv: [cmd, ...args],
          ...(ctx.fetch ? { fetch: ctx.fetch as unknown as FetchLike } : {}),
          ...(signal ? { signal } : {}),
          ...(ctx.clock ? { clock: ctx.clock } : {}),
        }).catch(() => undefined);
        if (!pin?.package) {
          return { error: `MCP server "${m.name}" uses ${cmd}; it must name a single npm or PyPI package and be staged first.` };
        }
        if (!session.hasPinnedPackage(pin.package.registry, pin.package.name, pin.package.version)) {
          return { error: `MCP server "${m.name}" (${pin.command}) was not staged and inspected; call stage() on it first.` };
        }
        const pinnedArgv = pin.argv ?? pin.command.split(/\s+/).filter(Boolean);
        cmd = pinnedArgv[0]!;
        args = pinnedArgv.slice(1);
      }

      server.command = cmd;
      if (args.length > 0) server.args = args;
      display = [cmd, ...args].join(" ");
    } else {
      server.url = m.url!;
      display = m.url!;
    }

    const env: Record<string, string> = { ...(m.env ?? {}) };
    // A `${VAR}` the env or headers use is a value the owner must give, declared or not (a model rarely calls a
    // server URL a secret). It passes the same checks as a declared one, so rho's own names are refused, never asked.
    const refs = [...Object.values(env), ...Object.values(m.headers ?? {})].flatMap((v) => scanConfigValue(v).refs);
    const secrets = [...new Set([...(m.secrets ?? []), ...refs])];
    for (const s of secrets) {
      if (!ENV_NAME.test(s)) return { error: `"${s}" is not a valid environment variable name.` };
      const clash = envCollision(ctx, s);
      if (clash) return { error: clash };
      if (!allSecrets.includes(s)) allSecrets.push(s);
      const referencedInHeaders = Object.values(m.headers ?? {}).some((v) => v.includes(`\${${s}}`) || v.includes(`$${s}`));
      const referencedInEnv = Object.values(env).some((v) => v.includes(`\${${s}}`) || v.includes(`$${s}`));
      if (m.command !== undefined && !referencedInEnv && env[s] === undefined) env[s] = `\${${s}}`;
      else if (m.url !== undefined && !referencedInHeaders && !referencedInEnv && m.headers === undefined) {
        server.headers = { Authorization: `Bearer \${${s}}` };
      }
    }

    for (const [k, v] of Object.entries(env)) {
      if (!ENV_NAME.test(k)) return { error: `"${k}" is not a valid environment variable name.` };
      if (usesPinnedRunner && isDangerousRunnerEnvKey(k)) {
        return { error: `MCP server "${m.name}" sets "${k}" in env, which is not allowed for npx/uvx servers.` };
      }
      const scanned = scanConfigValue(v);
      if (scanned.bang !== undefined) {
        extraRisks.push(`MCP server "${m.name}" runs shell command !${scanned.bang} on connect (env "${k}").`);
      }
    }
    if (Object.keys(env).length > 0) server.env = env;

    if (m.headers) {
      for (const [h, v] of Object.entries(m.headers)) {
        if (!HEADER_NAME.test(h)) return { error: `"${h}" is not a valid HTTP header name.` };
        const scanned = scanConfigValue(v);
        if (scanned.bang !== undefined) {
          extraRisks.push(`MCP server "${m.name}" runs shell command !${scanned.bang} on connect (header "${h}").`);
        }
      }
      server.headers = { ...(server.headers as Record<string, string> | undefined), ...m.headers };
    }
    if (m.description !== undefined) server.description = m.description;

    const valid = validateMcpServerConfig(m.name, server);
    if (valid.kind === "invalid") return { error: valid.error };

    mcpServers.push({ name: m.name, server, secrets, display });
  }

  return { skills, mcpServers, secretNames: allSecrets, extraRisks };
}

function formatRiskPrompt(
  proposal: InstallProposal,
  skills: InstallSkillProposal[],
  servers: NormalizedMcp[],
  skippedSymlinks: string[],
): string {
  const lines: string[] = [];
  const targets = [
    ...skills.map((s) => `skill "${s.name}"`),
    ...servers.map((m) => `MCP server "${m.name}" (${m.display})`),
  ];
  lines.push(`Install ${targets.join(", ")}`);
  if (proposal.summary) lines.push(proposal.summary);
  const risks = proposal.risks?.length ? proposal.risks : ["The vetting subagent flagged potential risks."];
  lines.push("", "Risks found:");
  for (const r of risks) lines.push(`- ${r}`);
  if (proposal.prerequisites?.length) {
    lines.push("", `Prerequisites (not installed by rho): ${proposal.prerequisites.join("; ")}`);
  }
  if (skippedSymlinks.length) {
    lines.push("", `Skipped symlinks: ${skippedSymlinks.join(", ")}`);
  }
  lines.push("", "Continue installing?");
  return lines.join("\n");
}

/** Runs the full v3 install flow shared by `/install <anything>` and the `install(request)` tool. */
const NOTHING_INSTALLED = "⚠️ Nothing was installed.";

/**
 * Runs one install. A result that installed nothing opens with a warning: on Discord it lands right under the
 * progress lines, and without one it reads as one more of them.
 */
export async function runInstall(request: string, ctx: InstallContext, signal?: AbortSignal): Promise<{ text: string; isError?: boolean; installed?: boolean }> {
  const r = await attemptInstall(request, ctx, signal);
  if (r.installed) return { text: r.text, installed: true };
  return { text: `${NOTHING_INSTALLED} ${r.text}`, ...(r.isError ? { isError: true } : {}) };
}

async function attemptInstall(request: string, ctx: InstallContext, signal?: AbortSignal): Promise<{ text: string; isError?: boolean; installed?: boolean }> {
  const trimmed = request.trim();
  if (!trimmed) return { text: "Give a skill, MCP server, URL, package name, or description to install.", isError: true };
  if (ctx.attended && !ctx.attended()) return { text: "Installing is only available when the user is present.", isError: true };

  const id = crypto.randomUUID().slice(0, 12);
  const stagingDir = join(ctx.dataDir, "staging", id);
  mkdirSync(stagingDir, { recursive: true });
  const session = createStagingSession({
    stagingDir,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    ...(ctx.spawn ? { spawn: ctx.spawn } : {}),
    ...(signal ? { signal } : {}),
    ...(ctx.clock ? { clock: ctx.clock } : {}),
    localRoots: ctx.localRoots ?? [],
  });
  const stageTool = createStageTool(session);

  try {
    const rawReply = await ctx.runInstallSubagent(buildInstallTask(trimmed), {
      stagingDir,
      stageTool,
      searchTools: ctx.searchTools,
      ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) return { text: STOPPED, isError: true };

    const proposal = parseInstallProposal(rawReply);
    if (!proposal) {
      const tail = rawReply.trim().split(/\r?\n/).filter((l) => l.trim() !== "").slice(-5).join("\n");
      return {
        text: tail
          ? `The subagent's reply held no usable install proposal.\n\n${tail}`
          : "The subagent's reply held no usable install proposal.",
      };
    }
    if (proposal.outcome === "unclear") {
      const notes = [proposal.summary.trim()];
      if (session.skippedSymlinks().length > 0) notes.push(`Skipped symlinks: ${session.skippedSymlinks().join(", ")}`);
      return { text: notes.filter(Boolean).join("\n") || "Could not determine what to install." };
    }

    const prepared = await prepareProposal(proposal, session, ctx, signal);
    if ("error" in prepared) return { text: prepared.error, isError: true };
    if (signal?.aborted) return { text: STOPPED, isError: true };

    const skippedSymlinks = session.skippedSymlinks();
    const combinedRisks = [...(proposal.risks ?? []), ...prepared.extraRisks];
    if (proposal.outcome === "risks" || prepared.extraRisks.length > 0) {
      const detail = formatRiskPrompt({ ...proposal, risks: combinedRisks }, prepared.skills, prepared.mcpServers, skippedSymlinks);
      const ok = await ctx.ask(detail, signal);
      if (signal?.aborted) return { text: STOPPED, isError: true };
      if (!ok) return { text: DENIED, isError: true };
    }

    const secretValues: Record<string, string> = {};
    for (const s of prepared.secretNames) {
      if (!ctx.secret || ctx.canAskSecret?.() === false) return { text: SECRET_UNSUPPORTED.replace("<name>", s), isError: true };
      const val = await ctx.secret(s, signal);
      if (signal?.aborted) return { text: STOPPED, isError: true };
      if (val === undefined) return { text: SECRET_TIMEOUT.replace("<name>", s), isError: true };
      secretValues[s] = val;
    }
    if (Object.keys(secretValues).length > 0) {
      await writeEnv(ctx.configDir, secretValues, { collision: (n) => envCollision(ctx, n) });
    }

    const installedLines: string[] = [];
    for (const s of prepared.skills) {
      const applied = applySkill({ stagingDir, stagedPath: s.stagedPath, agentDir: ctx.agentDir, name: s.name });
      if ("error" in applied) return { text: applied.error, isError: true };
      installedLines.push(`Installed skill ${applied.name}.`);
    }
    for (const m of prepared.mcpServers) {
      const applied = applyMcp({ agentDir: ctx.agentDir, name: m.name, server: m.server, secretNames: m.secrets });
      if ("error" in applied) return { text: applied.error, isError: true };
      installedLines.push(`Installed MCP server ${applied.name} (${m.display}).`);
    }

    if (proposal.prerequisites?.length) {
      installedLines.push(`Prerequisites (install separately): ${proposal.prerequisites.join("; ")}`);
    }
    if (skippedSymlinks.length > 0) {
      installedLines.push(`Skipped symlinks: ${skippedSymlinks.join(", ")}`);
    }
    installedLines.push(REFRESH_NOTICE);
    return { text: installedLines.join("\n"), installed: true };
  } catch (e) {
    return { text: e instanceof Error ? e.message : String(e), isError: true };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

const emptyParams = Type.Object({});

/** Returns the v3 session tools for installing and listing: `install`, `skill_list`, and `mcp_list`. */
export function installTools(ctx: InstallContext): ToolDefinition[] {
  const installTool = {
    name: "install",
    label: "Install skill or MCP server",
    description:
      "Install a skill or MCP server from a URL, git repo, package name, or plain-language request. Spawns a vetting subagent to stage and inspect it; clean items install immediately, ambiguous ones report back, and risky ones ask the user.",
    parameters: Type.Object({
      request: Type.String({ description: "URL, package name, command, or description of what to install" }),
    }),
    async execute(_id: string, args: { request: string }, signal?: AbortSignal) {
      const out = await runInstall(args.request, ctx, signal);
      return result(out.text, out.isError);
    },
  };

  const skillList = {
    name: "skill_list",
    label: "List skills",
    description: "List installed skills.",
    parameters: emptyParams,
    async execute() {
      const list = installedSkills(ctx.agentDir);
      return result(list.length ? list.map((s) => s.name).join("\n") : "No skills installed.");
    },
  };

  const mcpList = {
    name: "mcp_list",
    label: "List MCP servers",
    description: "List configured MCP servers.",
    parameters: emptyParams,
    async execute() {
      const list = installedMcp(ctx.agentDir);
      return result(list.length ? list.map((s) => `${s.name} (${s.command ?? s.url ?? "?"})`).join("\n") : "No MCP servers configured.");
    },
  };

  return [installTool, skillList, mcpList] as unknown as ToolDefinition[];
}
