/**
 * Rendering the wizard's answers into `config.toml` and `.env`, and writing both atomically.
 * Nothing here prompts: it is pure text in, text out, plus one atomic write, so it is all testable.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigError, parseConfig, type RhoConfig } from "../config/load.ts";
import { resolveRoles } from "../models/roles.ts";

export interface McpAnswer { name: string; command: string; args?: string[]; trusted?: boolean }

/** Everything the wizard can set. An absent field is not written, so settings the wizard never asked about survive. */
export interface SetupAnswers {
  provider?: { id: string; baseUrl?: string; api?: string; apiKeyEnv?: string };
  /** `[models."<ref>"]` tables to make sure exist: a provider pi does not know has no models but these. */
  models?: string[];
  /** Only the roles the owner set: a role that is a table keeps its other keys (its fallback list). */
  roles?: Record<string, string>;
  discord?: { tokenEnv: string; ownerId: string; channels: string[] };
  timezone?: string;
  /** `policy: ""` clears the policy; undefined leaves it alone. */
  approval?: { mode: "ask" | "auto"; policy?: string; trustedMcp?: string[] };
  mcp?: McpAnswer[];
}

type Table = Record<string, unknown>;

const HEADER =
  "# Written by `rho setup`, which reads this file as its defaults. A hand edit is fine, but the next run rewrites the\n"
  + "# file: it keeps every setting, including the ones it does not ask about, and drops comments.\n";

function readExisting(existing: string | undefined): Table {
  if (!existing || !existing.trim()) return {};
  try {
    return parseToml(existing) as Table;
  } catch (e) {
    throw new ConfigError(`the existing config.toml is not valid TOML: ${(e as Error).message}`);
  }
}

/** The config text for a document: the answers applied over whatever the file already had. */
/**
 * Rewrites only the `[approval]` table's `trusted_mcp` line: the names given replace whatever is there.
 * Every other byte of the config stays the same, so a hand-edited file keeps its comments and order.
 */
/**
 * Rewrites `trusted_mcp` in the `[approval]` table only: a same-named key in another table is never
 * touched, a trailing comment and CRLF survive, and a one-line or multi-line array is replaced whole.
 */
export function withTrustedMcp(configText: string, names: string[]): string {
  const value = `[${names.map((n) => JSON.stringify(n)).join(", ")}]`;
  const eol = configText.includes("\r\n") ? "\r\n" : "\n";
  const lines = configText.split(/\r?\n/);
  // A table header may be indented and carry a comment; both are valid TOML.
  const header = lines.findIndex((l) => /^[ \t]*\[approval\][ \t]*(?:#.*)?$/.test(l));
  // The table's body ends at the next section header (or the end).
  let end = lines.length;
  if (header >= 0) {
    for (let i = header + 1; i < lines.length; i++) {
      if (/^[ \t]*\[/.test(lines[i]!)) { end = i; break; }
    }
  }
  let at = -1;
  if (header >= 0) {
    for (let i = header + 1; i < end; i++) {
      if (/^[ \t]*trusted_mcp[ \t]*=/.test(lines[i]!)) { at = i; break; }
    }
  }
  if (at >= 0) {
    const first = lines[at]!;
    const indent = first.slice(0, first.length - first.trimStart().length);
    // The value may span lines: replace through the line that closes the array, keeping what follows it.
    let close = at;
    let tail = "";
    const eq = first.indexOf("=");
    const rest = first.slice(eq + 1);
    if (rest.includes("]")) {
      tail = rest.slice(rest.indexOf("]") + 1);
    } else {
      for (let i = at + 1; i < end; i++) {
        if (lines[i]!.includes("]")) {
          close = i;
          tail = lines[i]!.slice(lines[i]!.indexOf("]") + 1);
          break;
        }
      }
    }
    lines.splice(at, close - at + 1, `${indent}trusted_mcp = ${value}${tail}`);
    return lines.join(eol);
  }
  if (header >= 0) {
    lines.splice(header + 1, 0, `trusted_mcp = ${value}`);
    return lines.join(eol);
  }
  return `${configText.replace(/\s+$/, "")}${eol}${eol}[approval]${eol}trusted_mcp = ${value}${eol}`;
}

export function renderConfig(existing: string | undefined, a: SetupAnswers): string {
  const doc = readExisting(existing);
  const table = (key: string): Table => {
    const v = doc[key];
    if (v === undefined) return {};
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new ConfigError(`config.toml: ${key} must be a table`);
    return v as Table;
  };

  if (a.provider) {
    const providers = table("providers");
    const cur = (providers[a.provider.id] as Table | undefined) ?? {};
    const next: Table = { ...cur };
    if (a.provider.baseUrl) next.base_url = a.provider.baseUrl;
    if (a.provider.api) next.api = a.provider.api;
    if (a.provider.apiKeyEnv) next.api_key_env = a.provider.apiKeyEnv;
    providers[a.provider.id] = next;
    doc.providers = providers;
  }
  if (a.models?.length) {
    const models = table("models");
    for (const ref of a.models) if (models[ref] === undefined) models[ref] = {};
    doc.models = models;
  }
  if (a.roles) {
    const roles = table("roles");
    for (const [name, model] of Object.entries(a.roles)) {
      const cur = roles[name];
      // A role written as a table keeps its other keys (the fallback list); only its model changes.
      roles[name] = cur !== null && typeof cur === "object" && !Array.isArray(cur) ? { ...(cur as Table), model } : model;
    }
    doc.roles = roles;
  }
  if (a.discord) {
    const discord = table("discord");
    discord.token_env = a.discord.tokenEnv;
    discord.owner_id = a.discord.ownerId;
    discord.channels = a.discord.channels;
    doc.discord = discord;
  }
  if (a.timezone) {
    const general = table("general");
    general.timezone = a.timezone;
    doc.general = general;
  }
  if (a.approval) {
    const approval = table("approval");
    approval.mode = a.approval.mode;
    if (a.approval.policy === "") delete approval.policy;
    else if (a.approval.policy !== undefined) approval.policy = a.approval.policy;
    if (a.approval.trustedMcp !== undefined) approval.trusted_mcp = a.approval.trustedMcp;
    doc.approval = approval;
  }
  return HEADER + stringifyToml(doc) + "\n";
}

/** `KEY=value` lines, merged over an existing .env; an unchanged key keeps its old line verbatim. */
export function renderEnv(existing: string | undefined, secrets: Record<string, string | undefined>): string {
  const lines = (existing ?? "").split(/\r?\n/);
  const kept: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) {
      kept.push(line);                    // a comment or a blank line; trailing blanks are trimmed below
      continue;
    }
    const key = m[1]!;
    if (!(key in secrets)) {
      kept.push(line);                    // not ours to touch
      continue;
    }
    seen.add(key);
    const value = secrets[key];
    if (value === undefined) continue;    // dropped on purpose
    kept.push(`${key}=${quoteEnv(value)}`);
  }
  while (kept.length && kept[kept.length - 1]!.trim() === "") kept.pop();
  for (const [key, value] of Object.entries(secrets)) {
    if (value === undefined || seen.has(key)) continue;
    kept.push(`${key}=${quoteEnv(value)}`);
  }
  return `${kept.join("\n").replace(/\n+$/, "")}\n`;
}

/**
 * A value with a space, `#` or quote is quoted; anything else stays bare, as the loader accepts both. The loader
 * does not unescape, so the quote kind is chosen to need no escape; a value with both kinds, or a newline, cannot
 * be written to a .env file and is refused.
 */
function quoteEnv(v: string): string {
  if (/[\r\n]/.test(v)) throw new ConfigError("a secret cannot contain a line break");
  if (!/[\s#"']/.test(v)) return v;
  if (!v.includes('"')) return `"${v}"`;
  if (!v.includes("'")) return `'${v}'`;
  throw new ConfigError("a secret that contains both ' and \" cannot be stored in .env");
}

/**
 * Parses the rendered config with the real loader and resolves its roles, so `rho serve` never meets a config
 * the wizard itself could not have loaded. A bot token the owner has not set yet is stood in for: the wizard's
 * job is to reach a writable config, and serve still refuses to start without the real token.
 */
export function validateConfig(text: string, env: Record<string, string | undefined>, configFile: string): RhoConfig {
  const doc = parseToml(text) as Record<string, unknown>;
  const discord = typeof doc.discord === "object" && doc.discord !== null ? (doc.discord as Record<string, unknown>) : undefined;
  const tokenEnv = typeof discord?.token_env === "string" ? discord.token_env : "DISCORD_BOT_TOKEN";
  const withToken = { ...env, [tokenEnv]: env[tokenEnv] ?? "not-set-yet" };
  const cfg = parseConfig(text, withToken, configFile);
  resolveRoles(cfg.roles);   // role cycles and unknown roles are checked here, not by the parser
  return cfg;
}

export interface WritePlan {
  configFile: string;
  envFile: string;
  config: string;
  env: string;
  /** pi's agent/mcp.json, complete: written only when present. */
  mcp?: { file: string; text: string };
}

/** The file a path really is: a symlink is followed, so the link survives a write; a missing file is itself. */
function target(path: string): string {
  try {
    return realpathSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return path;
    throw e;
  }
}

/**
 * Writes the files through temporaries and renames, so a failure leaves the previous files intact. Every
 * temporary is complete before any rename, and each sits beside the real file (a symlinked path is written
 * through, so the link stays a link). `.env` is mode 0600 from its first byte; `config.toml` keeps its old mode.
 * The renames are one after another, not one step: mcp.json first, then `.env`, then config.toml, so a failure
 * part way leaves new servers or new keys beside the old config, which is harmless. Returns the real paths written.
 */
export function writeSetup(o: WritePlan): string[] {
  const jobs: { path: string; text: string; mode?: number }[] = [];
  if (o.mcp) jobs.push({ path: target(o.mcp.file), text: o.mcp.text });
  jobs.push({ path: target(o.envFile), text: o.env, mode: 0o600 });
  const configPath = target(o.configFile);
  let configMode: number | undefined;
  try {
    configMode = statSync(configPath).mode & 0o777;
  } catch { /* new file: the default mode */ }
  jobs.push({ path: configPath, text: o.config, ...(configMode !== undefined ? { mode: configMode } : {}) });

  const tmps: string[] = [];
  try {
    for (const j of jobs) {
      mkdirSync(dirname(j.path), { recursive: true });
      const tmp = `${j.path}.tmp`;
      tmps.push(tmp);
      // A leftover temporary would keep its old mode, so it goes first and the new one is created exclusively.
      rmSync(tmp, { force: true });
      writeFileSync(tmp, j.text, { flag: "wx", ...(j.mode !== undefined ? { mode: j.mode } : {}) });
      if (j.mode !== undefined) chmodSync(tmp, j.mode);
    }
    for (const j of jobs) renameSync(`${j.path}.tmp`, j.path);
  } catch (e) {
    for (const p of tmps) {
      try { rmSync(p, { force: true }); } catch { /* nothing to clean */ }
    }
    throw e;
  }
  return jobs.map((j) => j.path);
}

/** Reads a config file's text for the wizard; undefined when there is none yet. */
export function readConfigText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** Where the wizard writes when nothing names a file: next to the binary, then XDG (the same order serve reads). */
export function defaultConfigPath(env: Record<string, string | undefined>, execPath: string): string {
  if (env.RHO_CONFIG) return env.RHO_CONFIG;
  const xdg = join(env.XDG_CONFIG_HOME || join(env.HOME ?? "", ".config"), "rho", "config.toml");
  return existsSync(join(dirname(execPath), "config.toml")) ? join(dirname(execPath), "config.toml") : xdg;
}
