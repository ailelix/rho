/**
 * Rendering the wizard's answers into `config.toml` and `.env`, and writing both atomically.
 * Nothing here prompts: it is pure text in, text out, plus one atomic write, so it is all testable.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigError, parseConfig } from "../config/load.ts";
import { resolveRoles } from "../models/roles.ts";

export interface McpAnswer { name: string; command: string; args?: string[]; trusted?: boolean }

/** Everything the wizard can set. An absent field is not written, so settings the wizard never asked about survive. */
export interface SetupAnswers {
  provider?: { id: string; baseUrl?: string; api?: string; apiKeyEnv: string };
  roles?: Record<string, string>;
  discord?: { tokenEnv: string; ownerId: string; channels: string[] };
  timezone?: string;
  approval?: { mode: "ask" | "auto"; policy?: string; trustedMcp?: string[] };
  mcp?: McpAnswer[];
}

type Table = Record<string, unknown>;

const HEADER = "# Written by `rho setup`. Hand-edit freely: the wizard reads this file as its defaults.\n";

function readExisting(existing: string | undefined): Table {
  if (!existing || !existing.trim()) return {};
  try {
    return parseToml(existing) as Table;
  } catch (e) {
    throw new ConfigError(`the existing config.toml is not valid TOML: ${(e as Error).message}`);
  }
}

/** The config text for a document: the answers applied over whatever the file already had. */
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
    next.api_key_env = a.provider.apiKeyEnv;
    providers[a.provider.id] = next;
    doc.providers = providers;
  }
  if (a.roles) {
    const roles = table("roles");
    for (const [name, model] of Object.entries(a.roles)) roles[name] = model;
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
    if (a.approval.policy !== undefined) approval.policy = a.approval.policy;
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
      if (line.trim()) kept.push(line);   // a comment or a blank line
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
  for (const [key, value] of Object.entries(secrets)) {
    if (value === undefined || seen.has(key)) continue;
    kept.push(`${key}=${quoteEnv(value)}`);
  }
  return `${kept.join("\n").replace(/\n+$/, "")}\n`;
}

/** A value with a space, `#` or quote is quoted; anything else stays bare, as the loader accepts both. */
function quoteEnv(v: string): string {
  return /[\s#"']/.test(v) ? `"${v.replace(/"/g, '\\"')}"` : v;
}

/**
 * Parses the rendered config with the real loader and resolves its roles, so `rho serve` never meets a config
 * the wizard itself could not have loaded. A bot token the owner has not set yet is stood in for: the wizard's
 * job is to reach a writable config, and serve still refuses to start without the real token.
 */
export function validateConfig(text: string, env: Record<string, string | undefined>, configFile: string): void {
  const doc = parseToml(text) as Record<string, unknown>;
  const discord = typeof doc.discord === "object" && doc.discord !== null ? (doc.discord as Record<string, unknown>) : undefined;
  const tokenEnv = typeof discord?.token_env === "string" ? discord.token_env : "DISCORD_BOT_TOKEN";
  const withToken = { ...env, [tokenEnv]: env[tokenEnv] ?? "not-set-yet" };
  const cfg = parseConfig(text, withToken, configFile);
  resolveRoles(cfg.roles);   // role cycles and unknown roles are checked here, not by the parser
}

export interface WritePlan { dir: string; config: string; env: string }

/**
 * Writes both files through temporaries and renames, so a failure leaves the previous pair intact.
 * `env` is mode 0600; `config.toml` keeps the default mode.
 */
export function writeSetup(o: WritePlan): void {
  if (existsSync(o.dir) === false) mkdirSync(o.dir, { recursive: true });
  const configPath = join(o.dir, "config.toml");
  const envPath = join(o.dir, ".env");
  const configTmp = `${configPath}.tmp`;
  const envTmp = `${envPath}.tmp`;
  try {
    writeFileSync(envTmp, o.env, { mode: 0o600 });
    chmodSync(envTmp, 0o600);
    writeFileSync(configTmp, o.config);
    // Both temporaries are complete before either is renamed into place.
    renameSync(envTmp, envPath);
    renameSync(configTmp, configPath);
  } catch (e) {
    for (const p of [configTmp, envTmp]) {
      try { rmSync(p, { force: true }); } catch { /* nothing to clean */ }
    }
    throw e;
  }
}

/** The config a `--yes` run writes when there is nothing to go on: rho served by Discord, nothing else assumed. */
export function defaultAnswers(env: Record<string, string | undefined>): SetupAnswers {
  return {
    discord: { tokenEnv: "DISCORD_BOT_TOKEN", ownerId: "", channels: [] },
    timezone: env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    approval: { mode: "ask" },
  };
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
