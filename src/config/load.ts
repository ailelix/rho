import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseRule } from "./rule-syntax.ts";
import { isValidCidr, isValidIp, parseListenAddress } from "../utils/net.ts";
import { log, type Level } from "../log.ts";
import { ConfigError } from "./error.ts";
import { parsePlatforms, type PlatformsConfig } from "./platforms.ts";

export { ConfigError };

export const SEARCH_PROVIDERS = ["brave", "searxng", "tavily", "exa", "duckduckgo", "off"] as const;
export type SearchProvider = (typeof SEARCH_PROVIDERS)[number];
export const SEARCH_KEY_ENV: Partial<Record<SearchProvider, string>> = {
  brave: "BRAVE_API_KEY",
  tavily: "TAVILY_API_KEY",
  exa: "EXA_API_KEY",
};
export interface SearchConfig { provider: SearchProvider; apiKeyEnv?: string; apiKey?: string; baseUrl?: string }
export const SPEECH_PROVIDERS = ["openai", "elevenlabs"] as const;
export type SpeechProvider = (typeof SPEECH_PROVIDERS)[number];
export interface SttConfig {
  provider: SpeechProvider;
  baseUrl: string;
  model: string;
  language?: string;
  apiKey?: string;
  timeoutMs: number;
}
export interface TtsConfig {
  provider: SpeechProvider;
  baseUrl: string;
  model: string;
  voice: string;
  extra: Record<string, unknown>;
  apiKey?: string;
  timeoutMs: number;
  maxChars: number;
}
export interface SpeechConfig { stt?: SttConfig; tts?: TtsConfig }
/** An external Agent Client Protocol agent rho can drive as a subagent. */
export interface AcpAgentConfig {
  command: string;
  args: string[];
  /** The child's extra environment, `${VAR}` references already resolved from .env / the process. */
  env: Record<string, string>;
  /** Defaults to rho's workspace when absent. */
  cwd?: string;
}
export interface A2aAgentConfig {
  /** Agent Card URL or base URL (rho fetches `<base>/.well-known/agent-card.json`). */
  url: string;
  /** Bearer token, `${VAR}` references already resolved. */
  token?: string;
}
export interface A2aConfig { agents: Record<string, A2aAgentConfig> }
export const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type RoleSpec = { model: string; fallback: string[] };
export interface ProviderConfig { baseUrl?: string; apiKeyEnv?: string; api?: string; headers?: Record<string, string> }
export interface ModelOverride { contextWindow?: number; vision?: boolean }
export interface WebConfig {
  enabled: boolean;
  listen: string;
  hostname: string;
  port: number;
  trustedLan: string[];
  trustedProxies: string[];
  hosts: string[];
  credentials?: { user: string; password: string };
  /** Set when only one of RHO_WEB_USER / RHO_WEB_PASSWORD is set; names the missing variable. */
  missingCredential?: "RHO_WEB_USER" | "RHO_WEB_PASSWORD";
}
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export interface LogConfig { level: Level; maxSizeMb: number; keep: number }
export interface ExperimentalConfig { approvalDecision: boolean }
export interface RhoPaths { configFile: string; configDir: string; dataDir: string; workDir: string }
export interface RhoConfig {
  paths: RhoPaths;
  timezone: string;
  /** Configured messaging platforms under `[platforms.*]`. Tokens may be absent here; `rho serve` checks enabled ones. */
  platforms: PlatformsConfig;
  web: WebConfig;
  search: SearchConfig;
  speech: SpeechConfig;
  acp: { agents: Record<string, AcpAgentConfig> };
  a2a: A2aConfig;
  runs: { maxTurns: number; maxMinutes: number; progressEvery: number; progress: "default" | "detailed"; cleanupProgress: boolean; busyInput: "steer" | "queue"; autoResume: boolean };
  goal: { maxRounds: number; maxHours: number };
  sessions: {
    idleDisposeMinutes: number;
    /** Compact after a run once the context passes this fraction of the model's window; 0 turns it off. */
    compactAt: number;
  };
  roles: Record<string, RoleSpec>;
  models: Record<string, ModelOverride>;
  providers: Record<string, ProviderConfig>;
  approval: { mode: "ask" | "auto"; policy: string; timeoutSeconds: number; cronTimeoutSeconds: number; allow: string[]; ask: string[]; deny: string[] };
  cron: { enabled: boolean; jobTimeoutSeconds: number; tickSeconds: number };
  memory: {
    enabled: boolean;
    memoryBytes: number;
    userBytes: number;
    nudgeEveryTurns: number;
    nudgeEveryMinutes: number;
    idleRefreshMinutes: number;
    noteBytes: number;
    injectMaxNotes: number;
    injectMaxBytes: number;
    genericShare: number;
  };
  reflect: { maxChars: number; withheldResults: string[]; timeoutSeconds: number };
  log: LogConfig;
  experimental: ExperimentalConfig;
  /** The variable names `.env` defines, whether or not the process already had them: the agent's shell must not see these. */
  dotenvNames: string[];
}

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

/** RHO_CONFIG when set (it must exist); otherwise the first config.toml found next to the executable, then in XDG. */
export function findConfigFile(env: Env, execPath: string, exists: (p: string) => boolean = existsSync): string {
  if (env.RHO_CONFIG) {
    if (!exists(env.RHO_CONFIG)) throw new ConfigError(`RHO_CONFIG=${env.RHO_CONFIG} does not exist`);
    return env.RHO_CONFIG;
  }
  const candidates = [
    join(dirname(execPath), "config.toml"),
    join(env.XDG_CONFIG_HOME || join(env.HOME ?? "", ".config"), "rho", "config.toml"),
  ];
  const found = candidates.find((p) => exists(p));
  if (!found) throw new ConfigError(`no config.toml found; tried ${candidates.join(", ")} (run rho setup)`);
  return found;
}

function resolvePath(raw: string, env: Env, configDir: string): string {
  const home = env.HOME ?? "";
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return join(home, raw.slice(2));
  return isAbsolute(raw) ? raw : resolve(configDir, raw);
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

let warnedCompactAtTokens = false;

/** `[sessions] compact_at`, a fraction of the model's context window. The old `compact_at_tokens` is ignored, with one warning. */
function parseCompactAt(sessions: Record<string, unknown>): number {
  if (sessions.compact_at_tokens !== undefined && !warnedCompactAtTokens) {
    warnedCompactAtTokens = true;
    log.warn("sessions.compact_at_tokens was replaced by sessions.compact_at (a fraction of the model's context window, default 0.7) and is ignored", "config");
  }
  const v = sessions.compact_at;
  if (v === undefined) return 0.7;
  if (typeof v !== "number" || !(v >= 0 && v < 1)) {
    throw new ConfigError("sessions.compact_at must be a number from 0 up to (not including) 1, such as 0.7; 0 turns early compaction off");
  }
  return v;
}

function bool(v: unknown, key: string, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") throw new ConfigError(`${key} must be true or false`);
  return v;
}

function parseTimezone(v: unknown): string {
  if (v === undefined) return Intl.DateTimeFormat().resolvedOptions().timeZone;
  const tz = str(v, "general.timezone");
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
  } catch {
    throw new ConfigError(`general.timezone "${tz}" is not a valid IANA time zone`);
  }
  return tz!;
}

function parseSearch(raw: unknown, env: Env): SearchConfig {
  if (raw === undefined) return { provider: "off" };
  const s = table(raw, "search");
  const rawProvider = s.provider ?? "off";
  if (typeof rawProvider !== "string" || !(SEARCH_PROVIDERS as readonly string[]).includes(rawProvider)) {
    throw new ConfigError(`search.provider must be one of ${SEARCH_PROVIDERS.join(", ")}`);
  }
  const provider = rawProvider as SearchProvider;
  const rawKeyEnv = str(s.api_key_env, "search.api_key_env");
  if (rawKeyEnv !== undefined && !ENV_NAME_RE.test(rawKeyEnv)) {
    throw new ConfigError("search.api_key_env must be a valid environment variable name");
  }
  const apiKeyEnv = rawKeyEnv ?? SEARCH_KEY_ENV[provider];
  const apiKey = apiKeyEnv ? env[apiKeyEnv] : undefined;
  const baseUrl = str(s.base_url, "search.base_url");
  if (baseUrl !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new ConfigError("search.base_url must be a valid http:// or https:// URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ConfigError("search.base_url must be a valid http:// or https:// URL");
    }
  }
  if (provider === "searxng" && !baseUrl) {
    throw new ConfigError('search.base_url is required when search.provider is "searxng"');
  }
  return {
    provider,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  };
}

const ELEVENLABS_BASE_URL = "https://api.elevenlabs.io";

function parseSpeechEndpoint(
  raw: unknown,
  key: string,
  env: Env,
  defaults: { elevenlabsModel: string; timeoutSeconds: number },
): { table: Table; provider: SpeechProvider; baseUrl: string; model: string; apiKey?: string; timeoutMs: number } | undefined {
  const t = table(raw, key);
  if (!bool(t.enabled, `${key}.enabled`, true)) return undefined;

  const rawProvider = t.provider;
  if (typeof rawProvider !== "string" || !(SPEECH_PROVIDERS as readonly string[]).includes(rawProvider)) {
    throw new ConfigError(`${key}.provider must be one of ${SPEECH_PROVIDERS.join(", ")}`);
  }
  const provider = rawProvider as SpeechProvider;

  const rawBaseUrl = str(t.base_url, `${key}.base_url`) ?? (provider === "elevenlabs" ? ELEVENLABS_BASE_URL : undefined);
  if (!rawBaseUrl) throw new ConfigError(`${key}.base_url is required for provider "${provider}"`);
  let parsed: URL;
  try {
    parsed = new URL(rawBaseUrl);
  } catch {
    throw new ConfigError(`${key}.base_url must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${key}.base_url must be a valid http:// or https:// URL`);
  }

  const model = str(t.model, `${key}.model`) ?? (provider === "elevenlabs" ? defaults.elevenlabsModel : undefined);
  if (!model) throw new ConfigError(`${key}.model is required for provider "${provider}"`);

  const rawKeyEnv = str(t.api_key_env, `${key}.api_key_env`);
  if (rawKeyEnv !== undefined && !ENV_NAME_RE.test(rawKeyEnv)) {
    throw new ConfigError(`${key}.api_key_env must be a valid environment variable name`);
  }
  const apiKeyEnv = rawKeyEnv ?? (provider === "elevenlabs" ? "ELEVENLABS_API_KEY" : undefined);
  const apiKey = apiKeyEnv ? env[apiKeyEnv] : undefined;

  const timeoutSeconds = count(t.timeout_seconds, `${key}.timeout_seconds`, defaults.timeoutSeconds);
  if (timeoutSeconds <= 0) throw new ConfigError(`${key}.timeout_seconds must be a positive integer`);

  return {
    table: t,
    provider,
    baseUrl: rawBaseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    timeoutMs: timeoutSeconds * 1000,
  };
}

export function parseSpeech(raw: unknown, env: Env): SpeechConfig {
  if (raw === undefined) return {};
  const s = table(raw, "speech");
  const out: SpeechConfig = {};

  if (s.stt !== undefined) {
    const ep = parseSpeechEndpoint(s.stt, "speech.stt", env, { elevenlabsModel: "scribe_v2", timeoutSeconds: 60 });
    if (ep) {
      const language = str(ep.table.language, "speech.stt.language");
      out.stt = {
        provider: ep.provider,
        baseUrl: ep.baseUrl,
        model: ep.model,
        ...(language ? { language } : {}),
        ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
        timeoutMs: ep.timeoutMs,
      };
    }
  }

  if (s.tts !== undefined) {
    const ep = parseSpeechEndpoint(s.tts, "speech.tts", env, { elevenlabsModel: "eleven_multilingual_v2", timeoutSeconds: 120 });
    if (ep) {
      const voice = str(ep.table.voice, "speech.tts.voice") ?? (ep.provider === "openai" ? "alloy" : undefined);
      if (!voice) throw new ConfigError(`speech.tts.voice is required for provider "${ep.provider}"`);
      const extra = { ...table(ep.table.extra, "speech.tts.extra") };
      const maxChars = count(ep.table.max_chars, "speech.tts.max_chars", 2000);
      if (maxChars <= 0) throw new ConfigError("speech.tts.max_chars must be a positive integer");
      out.tts = {
        provider: ep.provider,
        baseUrl: ep.baseUrl,
        model: ep.model,
        voice,
        extra,
        ...(ep.apiKey ? { apiKey: ep.apiKey } : {}),
        timeoutMs: ep.timeoutMs,
        maxChars,
      };
    }
  }

  return out;
}

/** `${VAR}` references are resolved from the environment (which already includes `.env`); an unset one is a config error. */
function expandEnvRefs(value: string, key: string, env: Env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const v = env[name];
    if (v === undefined) throw new ConfigError(`${key} references \${${name}}, which is not set (put it in .env)`);
    return v;
  });
}

function parseAcp(raw: unknown, env: Env, configDir: string): RhoConfig["acp"] {
  const a = table(raw, "acp");
  const agentsTable = table(a.agents, "acp.agents");
  const agents: Record<string, AcpAgentConfig> = {};
  for (const [name, value] of Object.entries(agentsTable)) {
    const key = `acp.agents.${name}`;
    const t = table(value, key);
    const command = str(t.command, `${key}.command`);
    if (!command) throw new ConfigError(`${key}.command is required`);
    const args = strList(t.args, `${key}.args`);
    const envTable = table(t.env, `${key}.env`);
    const childEnv: Record<string, string> = {};
    for (const [envName, envValue] of Object.entries(envTable)) {
      if (!ENV_NAME_RE.test(envName)) throw new ConfigError(`${key}.env.${envName} is not a valid environment variable name`);
      if (typeof envValue !== "string") throw new ConfigError(`${key}.env.${envName} must be a string`);
      childEnv[envName] = expandEnvRefs(envValue, `${key}.env.${envName}`, env);
    }
    const cwdRaw = str(t.cwd, `${key}.cwd`);
    const cwd = cwdRaw ? resolvePath(cwdRaw, env, configDir) : undefined;
    agents[name] = { command, args, env: childEnv, ...(cwd ? { cwd } : {}) };
  }
  return { agents };
}

function parseA2a(raw: unknown, env: Env): A2aConfig {
  const a = table(raw, "a2a");
  const agentsTable = table(a.agents, "a2a.agents");
  const agents: Record<string, A2aAgentConfig> = {};
  for (const [name, value] of Object.entries(agentsTable)) {
    const key = `a2a.agents.${name}`;
    const t = table(value, key);
    const url = str(t.url, `${key}.url`);
    if (!url) throw new ConfigError(`${key}.url is required`);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ConfigError(`${key}.url must be a valid http:// or https:// URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ConfigError(`${key}.url must be a valid http:// or https:// URL`);
    }
    const rawToken = str(t.token, `${key}.token`);
    const token = rawToken ? expandEnvRefs(rawToken, `${key}.token`, env) : undefined;
    agents[name] = { url, ...(token ? { token } : {}) };
  }
  return { agents };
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

function ruleList(v: unknown, key: string): string[] {
  const list = strList(v, key);
  list.forEach((s, i) => {
    try {
      parseRule(s);
    } catch (e) {
      throw new ConfigError(`${key}[${i}]: ${(e as Error).message}`);
    }
  });
  return list;
}

function parseExperimentalSection(raw: unknown): ExperimentalConfig {
  const e = table(raw, "experimental");
  return {
    approvalDecision: bool(e.approval_decision, "experimental.approval_decision", false),
  };
}

function parseLogSection(raw: unknown): LogConfig {
  const l = table(raw, "log");
  const level = l.level ?? "info";
  if (typeof level !== "string" || !(LOG_LEVELS as readonly string[]).includes(level)) {
    throw new ConfigError('log.level must be "debug", "info", "warn", or "error"');
  }
  const maxSizeMb = count(l.max_size_mb, "log.max_size_mb", 10);
  if (maxSizeMb <= 0) throw new ConfigError("log.max_size_mb must be a positive integer");
  const keep = count(l.keep, "log.keep", 5);
  return { level: level as Level, maxSizeMb, keep };
}

function parseReflectSection(raw: unknown): RhoConfig["reflect"] {
  const r = table(raw, "reflect");
  return {
    maxChars: count(r.max_chars, "reflect.max_chars", 12000),
    withheldResults: strList(r.withheld_results, "reflect.withheld_results"),
    timeoutSeconds: count(r.timeout_seconds, "reflect.timeout_seconds", 20),
  };
}

function parseGoalSection(raw: unknown): RhoConfig["goal"] {
  const g = table(raw, "goal");
  const maxRounds = count(g.max_rounds, "goal.max_rounds", 20);
  const rawHours = g.max_hours;
  let maxHours = 4;
  if (rawHours !== undefined) {
    if (typeof rawHours !== "number" || !Number.isFinite(rawHours) || rawHours < 0) {
      throw new ConfigError("goal.max_hours must be a non-negative number");
    }
    maxHours = rawHours;
  }
  return { maxRounds, maxHours };
}

function parseMemorySection(raw: unknown): RhoConfig["memory"] {
  const m = table(raw, "memory");
  const rawShare = m.generic_share;
  let genericShare = 0.1;
  if (rawShare !== undefined) {
    if (typeof rawShare !== "number" || !Number.isFinite(rawShare) || !(rawShare > 0 && rawShare <= 1)) {
      throw new ConfigError("memory.generic_share must be a number in (0, 1]");
    }
    genericShare = rawShare;
  }
  return {
    enabled: bool(m.enabled, "memory.enabled", true),
    memoryBytes: count(m.memory_bytes, "memory.memory_bytes", 8192),
    userBytes: count(m.user_bytes, "memory.user_bytes", 4096),
    nudgeEveryTurns: count(m.nudge_every_turns, "memory.nudge_every_turns", 20),
    nudgeEveryMinutes: count(m.nudge_every_minutes, "memory.nudge_every_minutes", 0),
    idleRefreshMinutes: count(m.idle_refresh_minutes, "memory.idle_refresh_minutes", 5),
    noteBytes: count(m.note_bytes, "memory.note_bytes", 2048),
    injectMaxNotes: count(m.inject_max_notes, "memory.inject_max_notes", 5),
    injectMaxBytes: count(m.inject_max_bytes, "memory.inject_max_bytes", 4000),
    genericShare,
  };
}

function parseCronSection(raw: unknown): RhoConfig["cron"] {
  const c = table(raw, "cron");
  const enabled = bool(c.enabled, "cron.enabled", true);
  const jobTimeout = count(c.job_timeout_seconds, "cron.job_timeout_seconds", 300);
  const tick = count(c.tick_seconds, "cron.tick_seconds", 30);
  if (jobTimeout <= 0) throw new ConfigError("cron.job_timeout_seconds must be a positive integer");
  if (tick <= 0) throw new ConfigError("cron.tick_seconds must be a positive integer");
  return { enabled, jobTimeoutSeconds: jobTimeout, tickSeconds: tick };
}

function parseWebSection(raw: unknown, env: Env): WebConfig {
  const w = table(raw, "web");
  const enabled = bool(w.enabled, "web.enabled", true);
  const listen = str(w.listen, "web.listen") ?? "127.0.0.1:7300";
  const parsedListen = parseListenAddress(listen);
  if (!parsedListen) throw new ConfigError(`web.listen "${listen}" must be host:port (or [ipv6]:port)`);
  const trustedLan = strList(w.trusted_lan, "web.trusted_lan");
  trustedLan.forEach((c, i) => {
    if (!isValidCidr(c)) throw new ConfigError(`web.trusted_lan[${i}]: "${c}" is not a valid CIDR`);
  });
  const trustedProxies = strList(w.trusted_proxies, "web.trusted_proxies");
  trustedProxies.forEach((ip, i) => {
    if (!isValidIp(ip)) throw new ConfigError(`web.trusted_proxies[${i}]: "${ip}" is not a valid IP address`);
  });
  const hosts = strList(w.hosts, "web.hosts").map((h) => h.trim()).filter(Boolean);
  const user = env.RHO_WEB_USER;
  const password = env.RHO_WEB_PASSWORD;
  const credentials = user && password ? { user, password } : undefined;
  const missingCredential = Boolean(user) !== Boolean(password)
    ? (user ? "RHO_WEB_PASSWORD" : "RHO_WEB_USER")
    : undefined;
  return {
    enabled,
    listen,
    hostname: parsedListen.hostname,
    port: parsedListen.port,
    trustedLan,
    trustedProxies,
    hosts,
    ...(credentials ? { credentials } : {}),
    ...(missingCredential ? { missingCredential } : {}),
  };
}

function parseApproval(raw: unknown): RhoConfig["approval"] {
  const a = table(raw, "approval");
  if (a.trusted_mcp !== undefined) {
    throw new ConfigError("approval.trusted_mcp was removed in v3; delete the trusted_mcp line under [approval] in config.toml");
  }
  const mode = a.mode ?? "auto";
  if (mode !== "ask" && mode !== "auto") throw new ConfigError('approval.mode must be "ask" or "auto"');
  if (a.policy !== undefined && typeof a.policy !== "string") throw new ConfigError("approval.policy must be a string");
  const timeout = a.timeout_seconds ?? 300;
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0)
    throw new ConfigError("approval.timeout_seconds must be a positive integer");
  const cronTimeout = a.cron_timeout_seconds ?? 43200;
  if (typeof cronTimeout !== "number" || !Number.isInteger(cronTimeout) || cronTimeout <= 0)
    throw new ConfigError("approval.cron_timeout_seconds must be a positive integer");
  return {
    mode,
    policy: (a.policy as string | undefined) ?? "",
    timeoutSeconds: timeout,
    cronTimeoutSeconds: cronTimeout,
    allow: ruleList(a.allow, "approval.allow"),
    ask: ruleList(a.ask, "approval.ask"),
    deny: ruleList(a.deny, "approval.deny"),
  };
}

export function parseConfig(toml: string, env: Env, configFile: string): RhoConfig {
  let doc: Table;
  try {
    doc = parseToml(toml) as Table;
  } catch (e) {
    throw new ConfigError(`config.toml is not valid TOML: ${(e as Error).message}`);
  }
  if (doc.timezone !== undefined) throw new ConfigError("timezone must be under [general]");
  if (doc.discord !== undefined) {
    throw new ConfigError("[discord] has moved to [platforms.discord]; run rho setup to move it, or rename the table");
  }
  if (isTable(doc.a2a) && doc.a2a.server !== undefined) {
    throw new ConfigError("[a2a.server] has moved to [platforms.a2a]; rename the table");
  }
  const general = table(doc.general, "general");
  const configDir = dirname(configFile);
  const xdgData = env.XDG_DATA_HOME || join(env.HOME ?? "", ".local", "share");
  const dir = (v: unknown, key: string, dflt: string) => {
    const raw = str(v, `general.${key}`);
    return raw ? resolvePath(raw, env, configDir) : dflt;
  };
  const paths: RhoPaths = {
    configFile,
    configDir,
    dataDir: dir(general.data_dir, "data_dir", join(xdgData, "rho", "data")),
    workDir: dir(general.work_dir, "work_dir", join(xdgData, "rho", "workspace")),
  };
  const runs = table(doc.runs, "runs");
  const busy = runs.busy_input ?? "steer";
  if (busy !== "steer" && busy !== "queue") throw new ConfigError('runs.busy_input must be "steer" or "queue"');
  const progress = runs.progress ?? "default";
  if (progress !== "default" && progress !== "detailed") throw new ConfigError('runs.progress must be "default" or "detailed"');
  const sessions = table(doc.sessions, "sessions");
  return {
    paths,
    timezone: parseTimezone(general.timezone),
    platforms: parsePlatforms(doc.platforms, env),
    web: parseWebSection(doc.web, env),
    search: parseSearch(doc.search, env),
    speech: parseSpeech(doc.speech, env),
    acp: parseAcp(doc.acp, env, configDir),
    a2a: parseA2a(doc.a2a, env),
    runs: {
      maxTurns: count(runs.max_turns, "runs.max_turns", 200),
      maxMinutes: count(runs.max_minutes, "runs.max_minutes", 20),
      progressEvery: count(runs.progress_every, "runs.progress_every", 10),
      progress,
      cleanupProgress: bool(runs.cleanup_progress, "runs.cleanup_progress", false),
      busyInput: busy,
      autoResume: bool(runs.auto_resume, "runs.auto_resume", true),
    },
    sessions: {
      idleDisposeMinutes: count(sessions.idle_dispose_minutes, "sessions.idle_dispose_minutes", 30),
      compactAt: parseCompactAt(sessions),
    },
    roles: parseRoles(doc.roles),
    models: parseModels(doc.models),
    providers: parseProviders(doc.providers),
    approval: parseApproval(doc.approval),
    cron: parseCronSection(doc.cron),
    goal: parseGoalSection(doc.goal),
    memory: parseMemorySection(doc.memory),
    reflect: parseReflectSection(doc.reflect),
    log: parseLogSection(doc.log),
    experimental: parseExperimentalSection(doc.experimental),
    dotenvNames: [],
  };
}

/** Key grammar shared by `.env` reading (`loadDotenv`), setup (`renderEnv`) and install (`writeEnv`). */
export const ENV_KEY_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

/** Quotes a `.env` value with `JSON.stringify` whenever needed, escaping U+2028/U+2029 so line splits preserve it. */
export function quoteEnvValue(value: string): string {
  const needsQuotes = value === "" || /[\r\n"#\s\\'\u2028\u2029\x00-\x1f\x7f]/.test(value);
  if (!needsQuotes) return value;
  return JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

/** Loads `.env` into env without overwriting; returns every variable name the file defines. */
export function loadDotenv(path: string, env: Env): string[] {
  const names: string[] = [];
  if (!existsSync(path)) return names;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = ENV_KEY_RE.exec(line);
    if (!m) continue;
    const raw = line.slice(m[0].length).replace(/^[ \t]+|[ \t]+$/g, "");
    // Double-quoted values are JSON strings (handles escaped `\"`, `\\`, `\n`, `\u2028`, `#`) plus an optional comment.
    const dq = /^("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/.exec(raw);
    const sq = !dq ? /^'([^']*)'\s*(?:#.*)?$/.exec(raw) : null;
    let value: string;
    if (dq) {
      try {
        value = JSON.parse(dq[1]!);
      } catch {
        value = dq[1]!.slice(1, -1);
      }
    } else if (sq) {
      value = sq[1]!;
    } else {
      value = raw.replace(/\s+#.*$/, "");
    }
    if (!names.includes(m[1]!)) names.push(m[1]!);
    if (env[m[1]!] === undefined) env[m[1]!] = value;
  }
  return names;
}

/**
 * Loads `<configDir>/.env` into env (never overwriting a set variable), then parses config.toml with env.
 * pi reads provider keys from process.env, so serve passes process.env; tests pass their own.
 */
export function loadConfig(configFile: string, env: Env = process.env): RhoConfig {
  const dotenvNames = loadDotenv(join(dirname(configFile), ".env"), env);
  if (!existsSync(configFile)) throw new ConfigError(`${configFile} not found (run rho setup)`);
  return { ...parseConfig(readFileSync(configFile, "utf8"), env, configFile), dotenvNames };
}
