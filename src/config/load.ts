import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";

export type RoleSpec = { model: string; fallback: string[] };
export interface ProviderConfig { baseUrl?: string; apiKeyEnv?: string; api?: string; headers?: Record<string, string> }
export interface ModelOverride { contextWindow?: number; vision?: boolean }
export interface RhoConfig {
  home: string;
  timezone: string;
  discord?: { tokenEnv: string; token: string; ownerId: string; channels: string[] };
  runs: { maxTurns: number; maxMinutes: number; progressEvery: number; cleanupProgress: boolean; busyInput: "steer" | "queue" };
  sessions: { idleDisposeMinutes: number; compactAtTokens: number };
  roles: Record<string, RoleSpec>;
  models: Record<string, ModelOverride>;
  providers: Record<string, ProviderConfig>;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

export function resolveHome(env: Env): string {
  const home = env.HOME ?? "";
  const raw = env.RHO_HOME;
  if (!raw) return join(home, ".rho");
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return raw;
}

const isTable = (v: unknown): v is Table => typeof v === "object" && v !== null && !Array.isArray(v);

function table(v: unknown, key: string): Table {
  if (v === undefined) return {};
  if (!isTable(v)) throw new ConfigError(`${key} must be a table`);
  return v;
}

function str(v: unknown, key: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "string" || v === "") throw new ConfigError(`${key} must be a non-empty string`);
  return v;
}

function strList(v: unknown, key: string): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ConfigError(`${key} must be a list of strings`);
  return v as string[];
}

function count(v: unknown, key: string, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new ConfigError(`${key} must be a non-negative integer`);
  return v;
}

function bool(v: unknown, key: string, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") throw new ConfigError(`${key} must be true or false`);
  return v;
}

function parseTimezone(v: unknown): string {
  if (v === undefined) return Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tz = str(v, "timezone");
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    throw new ConfigError(`timezone "${tz}" is not a valid IANA time zone`);
  }
  return tz!;
}

function parseDiscord(raw: unknown, env: Env): RhoConfig["discord"] {
  if (raw === undefined) return undefined;
  const d = table(raw, "discord");
  const tokenEnv = str(d.token_env, "discord.token_env") ?? "DISCORD_BOT_TOKEN";
  const ownerId = str(d.owner_id, "discord.owner_id");
  if (!ownerId || !/^\d+$/.test(ownerId)) throw new ConfigError("discord.owner_id must be a string of digits");
  const token = env[tokenEnv];
  if (!token) throw new ConfigError(`${tokenEnv} is not set (discord.token_env)`);
  return { tokenEnv, token, ownerId, channels: strList(d.channels, "discord.channels") };
}

function parseRoles(raw: unknown): Record<string, RoleSpec> {
  const t = table(raw, "roles");
  const roles: Record<string, RoleSpec> = {};
  for (const [name, v] of Object.entries(t)) {
    if (typeof v === "string") roles[name] = { model: str(v, `roles.${name}`)!, fallback: [] };
    else {
      const r = table(v, `roles.${name}`);
      const model = str(r.model, `roles.${name}.model`);
      if (!model) throw new ConfigError(`roles.${name}.model is required`);
      roles[name] = { model, fallback: strList(r.fallback, `roles.${name}.fallback`) };
    }
  }
  if (!roles.default) throw new ConfigError("roles.default is required");
  return roles;
}

function parseModels(raw: unknown): Record<string, ModelOverride> {
  const out: Record<string, ModelOverride> = {};
  for (const [ref, v] of Object.entries(table(raw, "models"))) {
    const m = table(v, `models."${ref}"`);
    const o: ModelOverride = {};
    if (m.context_window !== undefined) {
      if (typeof m.context_window !== "number" || !Number.isInteger(m.context_window) || m.context_window <= 0)
        throw new ConfigError(`models."${ref}".context_window must be a positive integer`);
      o.contextWindow = m.context_window;
    }
    if (m.vision !== undefined) o.vision = bool(m.vision, `models."${ref}".vision`, false);
    out[ref] = o;
  }
  return out;
}

function parseProviders(raw: unknown): Record<string, ProviderConfig> {
  const out: Record<string, ProviderConfig> = {};
  for (const [id, v] of Object.entries(table(raw, "providers"))) {
    const p = table(v, `providers.${id}`);
    const c: ProviderConfig = {};
    const baseUrl = str(p.base_url, `providers.${id}.base_url`);
    const apiKeyEnv = str(p.api_key_env, `providers.${id}.api_key_env`);
    const api = str(p.api, `providers.${id}.api`);
    if (baseUrl) c.baseUrl = baseUrl;
    if (apiKeyEnv) c.apiKeyEnv = apiKeyEnv;
    if (api) c.api = api;
    if (p.headers !== undefined) {
      const h = table(p.headers, `providers.${id}.headers`);
      for (const [k, hv] of Object.entries(h))
        if (typeof hv !== "string") throw new ConfigError(`providers.${id}.headers.${k} must be a string`);
      c.headers = h as Record<string, string>;
    }
    out[id] = c;
  }
  return out;
}

export function parseConfig(toml: string, env: Env, home: string): RhoConfig {
  let doc: Table;
  try {
    doc = parseToml(toml) as Table;
  } catch (e) {
    throw new ConfigError(`rho.toml is not valid TOML: ${(e as Error).message}`);
  }
  const runs = table(doc.runs, "runs");
  const busy = runs.busy_input ?? "steer";
  if (busy !== "steer" && busy !== "queue") throw new ConfigError('runs.busy_input must be "steer" or "queue"');
  const sessions = table(doc.sessions, "sessions");
  return {
    home,
    timezone: parseTimezone(doc.timezone),
    discord: parseDiscord(doc.discord, env),
    runs: {
      maxTurns: count(runs.max_turns, "runs.max_turns", 200),
      maxMinutes: count(runs.max_minutes, "runs.max_minutes", 20),
      progressEvery: count(runs.progress_every, "runs.progress_every", 10),
      cleanupProgress: bool(runs.cleanup_progress, "runs.cleanup_progress", false),
      busyInput: busy,
    },
    sessions: {
      idleDisposeMinutes: count(sessions.idle_dispose_minutes, "sessions.idle_dispose_minutes", 30),
      compactAtTokens: count(sessions.compact_at_tokens, "sessions.compact_at_tokens", 120000),
    },
    roles: parseRoles(doc.roles),
    models: parseModels(doc.models),
    providers: parseProviders(doc.providers),
  };
}

function loadDotenv(path: string): void {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m) continue;
    let value = m[2]!;
    const q = value[0];
    if ((q === '"' || q === "'") && value.length >= 2 && value.endsWith(q)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, "");
    if (process.env[m[1]!] === undefined) process.env[m[1]!] = value;
  }
}

export function loadConfig(home: string): RhoConfig {
  loadDotenv(join(home, ".env"));
  const path = join(home, "rho.toml");
  if (!existsSync(path)) throw new ConfigError(`${path} not found (run rho setup)`);
  return parseConfig(readFileSync(path, "utf8"), process.env, home);
}
