/**
 * Rendering the wizard's answers into `config.toml` and `.env`, and writing both atomically.
 * Nothing here prompts: it is pure text in, text out, plus one atomic write, so it is all testable.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigError, quoteEnvValue, type SearchProvider } from "./load.ts";

export interface McpAnswer { name: string; command?: string; args?: string[]; url?: string; env?: Record<string, string> }

/** Everything the wizard can set. An absent field is not written, so settings the wizard never asked about survive. */
export interface SetupAnswers {
  provider?: { id: string; baseUrl?: string; api?: string; apiKeyEnv?: string };
  /** `[models."<ref>"]` tables to make sure exist: a provider pi does not know has no models but these. */
  models?: string[];
  /** Only the roles the owner set: a role that is a table keeps its other keys (its fallback list). */
  roles?: Record<string, string>;
  /** Optional fallback list for `roles.default`: non-empty writes `{ model, fallback }`; empty array clears fallback to plain string. */
  defaultFallback?: string[];
  /** Per-platform `[platforms.<name>]` tables to write or merge; `null` removes that platform's table. */
  platforms?: Record<string, Record<string, unknown> | null>;
  /** Removes a legacy top-level `[discord]` table (used when setup migrates it to `[platforms.discord]`). */
  removeLegacyDiscord?: boolean;
  search?: { provider: SearchProvider; apiKeyEnv?: string; baseUrl?: string };
  timezone?: string;
  /** `policy: ""` clears the policy; undefined leaves it alone. */
  approval?: { mode?: "ask" | "auto"; policy?: string };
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
  if (a.roles || a.defaultFallback !== undefined) {
    const roles = table("roles");
    for (const [name, model] of Object.entries(a.roles ?? {})) {
      const cur = roles[name];
      // A role written as a table keeps its other keys (the fallback list); only its model changes.
      roles[name] = cur !== null && typeof cur === "object" && !Array.isArray(cur) ? { ...(cur as Table), model } : model;
    }
    if (a.defaultFallback !== undefined) {
      const curDef = roles.default;
      const curModel = typeof curDef === "string" ? curDef : curDef !== null && typeof curDef === "object" && !Array.isArray(curDef) && typeof (curDef as Table).model === "string" ? (curDef as Table).model as string : undefined;
      if (curModel !== undefined) {
        if (a.defaultFallback.length > 0) {
          const base = curDef !== null && typeof curDef === "object" && !Array.isArray(curDef) ? { ...(curDef as Table) } : {};
          roles.default = { ...base, model: curModel, fallback: a.defaultFallback };
        } else if (curDef !== null && typeof curDef === "object" && !Array.isArray(curDef)) {
          const rest = { ...(curDef as Table) };
          delete rest.fallback;
          delete rest.model;
          roles.default = Object.keys(rest).length > 0 ? { model: curModel, ...rest } : curModel;
        }
      }
    }
    doc.roles = roles;
  }
  if (a.removeLegacyDiscord) {
    delete doc.discord;
  }
  if (a.platforms) {
    const existingPlatforms = table("platforms");
    const merged: Table = { ...existingPlatforms };
    for (const [name, val] of Object.entries(a.platforms)) {
      if (val === null) {
        delete merged[name];
      } else {
        const cur = merged[name];
        const base = cur !== null && typeof cur === "object" && !Array.isArray(cur) ? { ...(cur as Table) } : {};
        const next: Table = { ...base };
        for (const [k, v] of Object.entries(val)) {
          if (v === undefined) delete next[k];
          else next[k] = v;
        }
        merged[name] = next;
      }
    }
    const ordered: Table = {};
    for (const name of ["discord", "telegram", "slack", "matrix", "qq"]) {
      if (name in merged) ordered[name] = merged[name];
    }
    for (const [name, val] of Object.entries(merged)) {
      if (!(name in ordered)) ordered[name] = val;
    }
    if (Object.keys(ordered).length > 0) doc.platforms = ordered;
    else delete doc.platforms;
  }
  if (a.search) {
    const search = table("search");
    search.provider = a.search.provider;
    if (a.search.apiKeyEnv) search.api_key_env = a.search.apiKeyEnv;
    else delete search.api_key_env;
    if (a.search.baseUrl) search.base_url = a.search.baseUrl;
    else delete search.base_url;
    doc.search = search;
  }
  if (a.timezone) {
    const general = table("general");
    general.timezone = a.timezone;
    doc.general = general;
  }
  if (a.approval) {
    const approval = table("approval");
    if (a.approval.mode !== undefined) approval.mode = a.approval.mode;
    if (a.approval.policy === "") delete approval.policy;
    else if (a.approval.policy !== undefined) approval.policy = a.approval.policy;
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
    kept.push(`${key}=${quoteEnvValue(value)}`);
  }
  while (kept.length && kept[kept.length - 1]!.trim() === "") kept.pop();
  for (const [key, value] of Object.entries(secrets)) {
    if (value === undefined || seen.has(key)) continue;
    kept.push(`${key}=${quoteEnvValue(value)}`);
  }
  return `${kept.join("\n").replace(/\n+$/, "")}\n`;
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
export function writeConfig(o: WritePlan): string[] {
  const jobs: { path: string; text: string; mode?: number }[] = [];
  if (o.mcp) jobs.push({ path: target(o.mcp.file), text: o.mcp.text, mode: 0o600 });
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
