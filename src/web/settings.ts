import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import { log } from "../log.ts";
import { loadDotenv, parseConfig, type RhoConfig } from "../config/load.ts";
import { classifyChanges, configChanges, envChanges, type LiveHow } from "../config/live.ts";
import { readConfigText, renderEnv, writeConfig } from "../config/write.ts";
import { modelChoices, providerChoices, providerKeyEnv, providerKeyEnvs } from "../models/choices.ts";
import { KNOWN_ROLES, validateConfig } from "../models/roles.ts";
import { writeModelsJson } from "../models/runtime.ts";
import type { CatalogProvider } from "../models/catalog.ts";
import type { WebSessionStore } from "../store/db.ts";
import { validateWebStartup } from "./auth.ts";
import { OAuthCoordinator } from "./oauth.ts";
import { createSettings2Handler, type Settings2Options } from "./settings2.ts";
import { decodeParam, json, type WebRequestContext } from "./server.ts";

export const BUILTIN_ROLE_NAMES = KNOWN_ROLES;

export interface BuiltinProviderView {
  id: string;
  name: string;
  auth: "api_key" | "oauth";
  configured: boolean;
  apiKeyEnv?: string;
  hasSecret: boolean;
  /** Where the API key comes from: rho's env file (removable here), the process environment (not), or nowhere. */
  keySource: "file" | "environment" | null;
  /** pi holds a credential for this provider in its own store (an OAuth login, or a key added through pi). */
  credentialStored: boolean;
  models: string[];
  override?: { baseUrl?: string; apiKeyEnv?: string };
}

export interface CustomProviderView {
  id: string;
  baseUrl: string;
  api: string;
  apiKeyEnv?: string;
  hasSecret: boolean;
}

export interface ModelOverrideView {
  ref: string;
  contextWindow?: number;
  vision?: boolean;
}

export interface RoleEntryView {
  name: string;
  model: string;
  fallback: string[];
}

export interface DiscordPlatformView {
  enabled: boolean;
  ownerId: string;
  channels: string[];
  /** `[platforms.discord] home_channel`: "dm", a channel id, or "" when unset. */
  homeChannel: string;
  tokenEnv: string;
  hasToken: boolean;
}

export interface TelegramPlatformView {
  enabled: boolean;
  ownerId: string;
  chats: string[];
  homeChannel: string;
  tokenEnv: string;
  hasToken: boolean;
}

export interface SlackPlatformView {
  enabled: boolean;
  ownerId: string;
  channels: string[];
  homeChannel: string;
  botTokenEnv: string;
  hasBotToken: boolean;
  appTokenEnv: string;
  hasAppToken: boolean;
}

export interface MatrixPlatformView {
  enabled: boolean;
  homeserver: string;
  ownerId: string;
  rooms: string[];
  homeChannel: string;
  accessTokenEnv: string;
  hasAccessToken: boolean;
}

export interface QqPlatformView {
  enabled: boolean;
  appId: string;
  ownerId: string;
  groupOwnerIds: string[];
  groups: string[];
  homeChannel: string;
  appSecretEnv: string;
  hasAppSecret: boolean;
}

export interface AcpAgentView {
  name: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface A2aAgentView {
  name: string;
  url: string;
  /** The configured `${VAR}` reference; empty when the token is literal (never returned as a value). */
  tokenRef: string;
  hasToken: boolean;
}

export interface A2aServerView {
  enabled: boolean;
  name: string;
  description: string;
  idleOffloadDays: number;
  tokenEnv: string;
  hasToken: boolean;
  agentCardUrl: string;
}

export interface PlatformsSnapshot {
  discord: DiscordPlatformView | null;
  telegram: TelegramPlatformView | null;
  slack: SlackPlatformView | null;
  matrix: MatrixPlatformView | null;
  qq: QqPlatformView | null;
  a2a: A2aServerView | null;
}

export interface SettingsSnapshot {
  restartRequired: boolean;
  pendingRestart: string[];
  appliedLive: string[];
  /** A restart was requested and this process is draining its runs before it exits. */
  restarting: boolean;
  /** Differs between processes: the WebUI waits for a new one to know a restart finished. */
  bootId: string;
  providers: {
    builtins: BuiltinProviderView[];
    custom: CustomProviderView[];
    models: ModelOverrideView[];
  };
  roles: {
    entries: RoleEntryView[];
    builtinNames: string[];
  };
  platforms: PlatformsSnapshot;
  general: {
    timezone: string;
    runs: RhoConfig["runs"];
    sessions: RhoConfig["sessions"];
    goal: RhoConfig["goal"];
    log: RhoConfig["log"];
    experimental: RhoConfig["experimental"];
    search: {
      provider: string;
      baseUrl: string;
      apiKeyEnv: string;
      hasSecret: boolean;
    };
  };
  web: {
    enabled: boolean;
    listen: string;
    trustedLan: string[];
    trustedProxies: string[];
    hosts: string[];
    hasCredentials: boolean;
  };
  approval: {
    mode: "ask" | "auto";
    policy: string;
    savedRules?: { allow: string[]; ask: string[]; deny: string[] };
    rulesPath?: string;
  };
  memory: RhoConfig["memory"];
  acp: AcpAgentView[];
  a2a: {
    agents: A2aAgentView[];
  };
}

export interface SettingsHandlerDeps {
  configFile: string;
  envFile: string;
  agentDir: string;
  runtime: ModelRuntime;
  /** The providers' model lists, for the model pickers (`GET /api/models` and `GET /api/models/decisions`). */
  catalog?: {
    fresh(o?: { force?: boolean }): Promise<CatalogProvider[]>;
    decisionModels?(o?: { force?: boolean }): Promise<CatalogProvider[]>;
  };
  env: Record<string, string | undefined>;
  webSessions?: WebSessionStore;
  onWebCredentialsChanged?: () => void;
  onConfigChanged?: (
    next: RhoConfig,
    live: { key: string; how: LiveHow }[],
    env: Record<string, string | undefined>,
  ) => Promise<{ failed: { key: string; error: string }[] }>;
  onRestart?: () => Promise<void>;
  settings2?: Settings2Options;
}

type TomlObj = Record<string, unknown>;

function ensureTable(root: TomlObj, key: string): TomlObj {
  const cur = root[key];
  if (cur && typeof cur === "object" && !Array.isArray(cur)) return cur as TomlObj;
  const fresh: TomlObj = {};
  root[key] = fresh;
  return fresh;
}

function isTomlTable(v: unknown): v is TomlObj {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function envFileValues(deps: SettingsHandlerDeps): Record<string, string | undefined> {
  const fromFile: Record<string, string | undefined> = {};
  loadDotenv(deps.envFile, fromFile);
  return fromFile;
}

function effectiveEnv(deps: SettingsHandlerDeps): Record<string, string | undefined> {
  return { ...deps.env, ...envFileValues(deps) };
}

/**
 * pi says the provider's credentials come from the environment, but none of its key variables is set any more.
 * Providers pi-ai lists no key variable for (AWS, Google ADC: ambient credentials) keep pi's answer.
 */
function envKeyGone(runtime: ModelRuntime, providerId: string, env: Record<string, string | undefined>): boolean {
  if (runtime.getProviderAuthStatus(providerId).source !== "environment" || !providerKeyEnvs(providerId)) return false;
  return !findEnvKeys(providerId, definedOnly(env))?.length;
}

function definedOnly(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}

function keySource(
  envVar: string | undefined,
  fileEnv: Record<string, string | undefined>,
  processEnv: Record<string, string | undefined>,
): BuiltinProviderView["keySource"] {
  if (!envVar) return null;
  if (fileEnv[envVar]) return "file";
  return processEnv[envVar] ? "environment" : null;
}

function readRawRoles(toml: TomlObj): RoleEntryView[] {
  const raw = toml.roles;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const entries: RoleEntryView[] = [];
  for (const [name, val] of Object.entries(raw as TomlObj)) {
    if (typeof val === "string") {
      entries.push({ name, model: val, fallback: [] });
    } else if (val && typeof val === "object" && !Array.isArray(val)) {
      const t = val as TomlObj;
      const model = typeof t.model === "string" ? t.model : "";
      const fallback = Array.isArray(t.fallback) ? t.fallback.filter((x): x is string => typeof x === "string") : [];
      entries.push({ name, model, fallback });
    }
  }
  return entries;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Creates the WebUI Settings I REST handler (`/api/settings/*` and `/api/system/restart`). */
export function createSettingsHandler(deps: SettingsHandlerDeps) {
  const pendingRestart = new Set<string>();
  let restarting = false;
  const bootId = crypto.randomUUID();
  const oauth = new OAuthCoordinator();

  function builtinKeyVars(cfg: RhoConfig, env: Record<string, string | undefined>): Set<string> {
    const vars = new Set<string>();
    for (const rp of deps.runtime.getProviders()) {
      const override = cfg.providers[rp.id];
      const defaultEnvVar = (rp.auth as { apiKey?: { envVar?: string } } | undefined)?.apiKey?.envVar;
      const apiKeyEnv = override?.apiKeyEnv ?? defaultEnvVar ?? providerKeyEnv(rp.id, env);
      if (apiKeyEnv) vars.add(apiKeyEnv);
      for (const k of providerKeyEnvs(rp.id) ?? []) vars.add(k);
    }
    for (const p of Object.values(cfg.providers)) {
      if (p.apiKeyEnv) vars.add(p.apiKeyEnv);
    }
    return vars;
  }

  function buildSnapshot(appliedLive: string[] = []): SettingsSnapshot {
    const configText = readConfigText(deps.configFile) ?? "";
    const env = effectiveEnv(deps);
    const toml = (configText.trim() ? parseToml(configText) : {}) as TomlObj;
    const cfg = parseConfig(configText, env, deps.configFile);

    const choices = providerChoices(deps.runtime);
    const builtinIds = new Set(choices.map((c) => c.id));
    const fileEnv = envFileValues(deps);
    const runtimeProvidersById = new Map(deps.runtime.getProviders().map((p) => [p.id, p]));

    const builtins: BuiltinProviderView[] = choices.map((c) => {
      const rp = runtimeProvidersById.get(c.id);
      const override = cfg.providers[c.id];
      const defaultEnvVar = (rp?.auth as { apiKey?: { envVar?: string } } | undefined)?.apiKey?.envVar;
      // pi's real providers carry no envVar on their auth entry; pi-ai's env key table names it then.
      const apiKeyEnv = override?.apiKeyEnv ?? defaultEnvVar ?? providerKeyEnv(c.id, env);
      return {
        id: c.id,
        name: c.name,
        auth: c.auth,
        // pi reads the environment when rho starts: a key removed since then still counts there until a restart.
        configured: (c.configured && !envKeyGone(deps.runtime, c.id, env)) || Boolean(apiKeyEnv && env[apiKeyEnv]),
        ...(apiKeyEnv ? { apiKeyEnv } : {}),
        hasSecret: Boolean(apiKeyEnv && env[apiKeyEnv]),
        keySource: keySource(apiKeyEnv, fileEnv, deps.env),
        credentialStored: deps.runtime.getProviderAuthStatus(c.id).source === "stored",
        models: modelChoices(deps.runtime, c.id),
        ...(override ? { override: { baseUrl: override.baseUrl, apiKeyEnv: override.apiKeyEnv } } : {}),
      };
    });

    const custom: CustomProviderView[] = [];
    for (const [id, p] of Object.entries(cfg.providers)) {
      if (builtinIds.has(id)) continue;
      custom.push({
        id,
        baseUrl: p.baseUrl ?? "",
        api: p.api ?? "openai-completions",
        ...(p.apiKeyEnv ? { apiKeyEnv: p.apiKeyEnv } : {}),
        hasSecret: Boolean(p.apiKeyEnv && env[p.apiKeyEnv]),
      });
    }

    const models: ModelOverrideView[] = Object.entries(cfg.models).map(([ref, m]) => ({
      ref,
      ...(m.contextWindow !== undefined ? { contextWindow: m.contextWindow } : {}),
      ...(m.vision !== undefined ? { vision: m.vision } : {}),
    }));

    const rawSearch = (toml.search && typeof toml.search === "object" ? toml.search : {}) as TomlObj;
    const searchApiKeyEnv =
      cfg.search?.apiKeyEnv ??
      (typeof rawSearch.api_key_env === "string" ? rawSearch.api_key_env : "");

    const rawPlatforms = (toml.platforms && typeof toml.platforms === "object" && !Array.isArray(toml.platforms)
      ? toml.platforms
      : {}) as TomlObj;
    const rawDiscord = (rawPlatforms.discord && typeof rawPlatforms.discord === "object" && !Array.isArray(rawPlatforms.discord)
      ? rawPlatforms.discord
      : null) as TomlObj | null;
    const discordTokenEnv =
      cfg.platforms.discord?.tokenEnv ??
      (rawDiscord && typeof rawDiscord.token_env === "string" ? rawDiscord.token_env : "DISCORD_BOT_TOKEN");

    const rawTelegram = (rawPlatforms.telegram && typeof rawPlatforms.telegram === "object" && !Array.isArray(rawPlatforms.telegram)
      ? rawPlatforms.telegram
      : null) as TomlObj | null;
    const telegramTokenEnv =
      cfg.platforms.telegram?.tokenEnv ??
      (rawTelegram && typeof rawTelegram.token_env === "string" ? rawTelegram.token_env : "TELEGRAM_BOT_TOKEN");

    const rawSlack = (rawPlatforms.slack && typeof rawPlatforms.slack === "object" && !Array.isArray(rawPlatforms.slack)
      ? rawPlatforms.slack
      : null) as TomlObj | null;
    const slackBotTokenEnv =
      cfg.platforms.slack?.botTokenEnv ??
      (rawSlack && typeof rawSlack.bot_token_env === "string" ? rawSlack.bot_token_env : "SLACK_BOT_TOKEN");
    const slackAppTokenEnv =
      cfg.platforms.slack?.appTokenEnv ??
      (rawSlack && typeof rawSlack.app_token_env === "string" ? rawSlack.app_token_env : "SLACK_APP_TOKEN");

    const rawMatrix = (rawPlatforms.matrix && typeof rawPlatforms.matrix === "object" && !Array.isArray(rawPlatforms.matrix)
      ? rawPlatforms.matrix
      : null) as TomlObj | null;
    const matrixTokenEnv =
      cfg.platforms.matrix?.accessTokenEnv ??
      (rawMatrix && typeof rawMatrix.access_token_env === "string" ? rawMatrix.access_token_env : "MATRIX_ACCESS_TOKEN");

    const rawQq = (rawPlatforms.qq && typeof rawPlatforms.qq === "object" && !Array.isArray(rawPlatforms.qq)
      ? rawPlatforms.qq
      : null) as TomlObj | null;
    const qqAppSecretEnv =
      cfg.platforms.qq?.appSecretEnv ??
      (rawQq && typeof rawQq.app_secret_env === "string" ? rawQq.app_secret_env : "QQ_APP_SECRET");

    const rawAcp = (toml.acp && typeof toml.acp === "object" && !Array.isArray(toml.acp) ? toml.acp : {}) as TomlObj;
    const rawAcpAgents = (rawAcp.agents && typeof rawAcp.agents === "object" && !Array.isArray(rawAcp.agents) ? rawAcp.agents : {}) as TomlObj;
    const acp: AcpAgentView[] = Object.entries(rawAcpAgents).map(([name, value]) => {
      const t = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as TomlObj;
      const env = (t.env && typeof t.env === "object" && !Array.isArray(t.env) ? t.env : {}) as TomlObj;
      return {
        name,
        command: typeof t.command === "string" ? t.command : "",
        args: Array.isArray(t.args) ? t.args.filter((a): a is string => typeof a === "string") : [],
        cwd: typeof t.cwd === "string" ? t.cwd : "",
        env: Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string")),
      };
    });

    const rawA2a = (toml.a2a && typeof toml.a2a === "object" && !Array.isArray(toml.a2a) ? toml.a2a : {}) as TomlObj;
    const rawA2aAgents = (rawA2a.agents && typeof rawA2a.agents === "object" && !Array.isArray(rawA2a.agents) ? rawA2a.agents : {}) as TomlObj;
    const a2aAgents: A2aAgentView[] = Object.entries(rawA2aAgents).map(([name, value]) => {
      const t = (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as TomlObj;
      const token = typeof t.token === "string" ? t.token : "";
      return {
        name,
        url: typeof t.url === "string" ? t.url : "",
        tokenRef: /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(token) ? token : "",
        hasToken: token !== "",
      };
    });
    const rawA2aServer = rawPlatforms.a2a && typeof rawPlatforms.a2a === "object" && !Array.isArray(rawPlatforms.a2a)
      ? rawPlatforms.a2a as TomlObj
      : null;
    const a2aServer: A2aServerView | null = rawA2aServer
      ? (() => {
        const tokenEnv = cfg.platforms.a2a?.tokenEnv
          ?? (typeof rawA2aServer.token_env === "string" ? rawA2aServer.token_env : "RHO_A2A_TOKEN");
        return {
          enabled: cfg.platforms.a2a?.enabled ?? (typeof rawA2aServer.enabled === "boolean" ? rawA2aServer.enabled : true),
          name: cfg.platforms.a2a?.name ?? (typeof rawA2aServer.name === "string" ? rawA2aServer.name : "rho"),
          description: cfg.platforms.a2a?.description ?? (typeof rawA2aServer.description === "string" ? rawA2aServer.description : "rho's personal agent"),
          idleOffloadDays: cfg.platforms.a2a?.idleOffloadDays ?? 30,
          tokenEnv,
          hasToken: Boolean(env[tokenEnv]),
          agentCardUrl: `http://${cfg.web.listen}/.well-known/agent-card.json`,
        };
      })()
      : null;

    const pending = [...pendingRestart].sort();
    return {
      restartRequired: pending.length > 0,
      pendingRestart: pending,
      appliedLive,
      restarting,
      bootId,
      providers: { builtins, custom, models },
      roles: {
        entries: readRawRoles(toml),
        builtinNames: [...BUILTIN_ROLE_NAMES],
      },
      platforms: {
        discord: rawDiscord
          ? {
              enabled: cfg.platforms.discord?.enabled ?? (typeof rawDiscord.enabled === "boolean" ? rawDiscord.enabled : true),
              ownerId: cfg.platforms.discord?.ownerId ?? (typeof rawDiscord.owner_id === "string" ? rawDiscord.owner_id : ""),
              channels: cfg.platforms.discord?.channels ?? [],
              homeChannel: cfg.platforms.discord?.homeChannel ?? (typeof rawDiscord.home_channel === "string" ? rawDiscord.home_channel : ""),
              tokenEnv: discordTokenEnv,
              hasToken: Boolean(env[discordTokenEnv]),
            }
          : null,
        telegram: rawTelegram
          ? {
              enabled: cfg.platforms.telegram?.enabled ?? (typeof rawTelegram.enabled === "boolean" ? rawTelegram.enabled : true),
              ownerId: cfg.platforms.telegram?.ownerId ?? (typeof rawTelegram.owner_id === "string" ? rawTelegram.owner_id : ""),
              chats: cfg.platforms.telegram?.chats ?? [],
              homeChannel: cfg.platforms.telegram?.homeChannel ?? (typeof rawTelegram.home_channel === "string" ? rawTelegram.home_channel : ""),
              tokenEnv: telegramTokenEnv,
              hasToken: Boolean(env[telegramTokenEnv]),
            }
          : null,
        slack: rawSlack
          ? {
              enabled: cfg.platforms.slack?.enabled ?? (typeof rawSlack.enabled === "boolean" ? rawSlack.enabled : true),
              ownerId: cfg.platforms.slack?.ownerId ?? (typeof rawSlack.owner_id === "string" ? rawSlack.owner_id : ""),
              channels: cfg.platforms.slack?.channels ?? [],
              homeChannel: cfg.platforms.slack?.homeChannel ?? (typeof rawSlack.home_channel === "string" ? rawSlack.home_channel : ""),
              botTokenEnv: slackBotTokenEnv,
              hasBotToken: Boolean(env[slackBotTokenEnv]),
              appTokenEnv: slackAppTokenEnv,
              hasAppToken: Boolean(env[slackAppTokenEnv]),
            }
          : null,
        a2a: a2aServer,
        matrix: rawMatrix
          ? {
              enabled: cfg.platforms.matrix?.enabled ?? (typeof rawMatrix.enabled === "boolean" ? rawMatrix.enabled : true),
              homeserver: cfg.platforms.matrix?.homeserver ?? (typeof rawMatrix.homeserver === "string" ? rawMatrix.homeserver : ""),
              ownerId: cfg.platforms.matrix?.ownerId ?? (typeof rawMatrix.owner_id === "string" ? rawMatrix.owner_id : ""),
              rooms: cfg.platforms.matrix?.rooms ?? [],
              homeChannel: cfg.platforms.matrix?.homeChannel ?? (typeof rawMatrix.home_channel === "string" ? rawMatrix.home_channel : ""),
              accessTokenEnv: matrixTokenEnv,
              hasAccessToken: Boolean(env[matrixTokenEnv]),
            }
          : null,
        qq: rawQq
          ? {
              enabled: cfg.platforms.qq?.enabled ?? (typeof rawQq.enabled === "boolean" ? rawQq.enabled : true),
              appId: cfg.platforms.qq?.appId ?? (typeof rawQq.app_id === "string" ? rawQq.app_id : ""),
              ownerId: cfg.platforms.qq?.ownerId ?? (typeof rawQq.owner_id === "string" ? rawQq.owner_id : ""),
              groupOwnerIds: cfg.platforms.qq?.groupOwnerIds ?? [],
              groups: cfg.platforms.qq?.groups ?? [],
              homeChannel: cfg.platforms.qq?.homeChannel ?? (typeof rawQq.home_channel === "string" ? rawQq.home_channel : ""),
              appSecretEnv: qqAppSecretEnv,
              hasAppSecret: Boolean(env[qqAppSecretEnv]),
            }
          : null,
      },
      general: {
        timezone: cfg.timezone,
        runs: cfg.runs,
        sessions: cfg.sessions,
        goal: cfg.goal,
        log: cfg.log,
        experimental: cfg.experimental,
        search: {
          provider: cfg.search?.provider ?? (rawSearch.provider === "off" ? "off" : "off"),
          baseUrl: cfg.search?.baseUrl ?? (typeof rawSearch.base_url === "string" ? rawSearch.base_url : ""),
          apiKeyEnv: searchApiKeyEnv,
          hasSecret: Boolean(searchApiKeyEnv && env[searchApiKeyEnv]),
        },
      },
      web: {
        enabled: cfg.web.enabled,
        listen: cfg.web.listen,
        trustedLan: cfg.web.trustedLan,
        trustedProxies: cfg.web.trustedProxies,
        hosts: cfg.web.hosts,
        hasCredentials: Boolean(cfg.web.credentials),
      },
      approval: {
        mode: cfg.approval.mode,
        policy: cfg.approval.policy,
        ...(deps.settings2?.ruleFile ? { savedRules: deps.settings2.ruleFile.rawRules() } : {}),
        ...(deps.settings2?.rulesPath ? { rulesPath: deps.settings2.rulesPath } : {}),
      },
      memory: cfg.memory,
      acp,
      a2a: { agents: a2aAgents },
    };
  }

  async function applyUpdate(
    mutate: (toml: TomlObj, secrets: Record<string, string | undefined>, curEnv: Record<string, string | undefined>) => void | string,
    opts: { syncModelsJson?: boolean } = {},
  ): Promise<{ ok: true; snapshot: SettingsSnapshot } | { ok: false; error: string }> {
    const existingConfig = readConfigText(deps.configFile);
    let toml: TomlObj;
    try {
      toml = (existingConfig?.trim() ? parseToml(existingConfig) : {}) as TomlObj;
    } catch (e) {
      return { ok: false, error: `Existing config is not valid TOML: ${errMsg(e)}` };
    }

    const curEnv = effectiveEnv(deps);
    let prevCfg: RhoConfig | undefined;
    try {
      if (existingConfig !== undefined) prevCfg = parseConfig(existingConfig, curEnv, deps.configFile);
    } catch {
      prevCfg = undefined;
    }
    const prevKeyVars = prevCfg ? builtinKeyVars(prevCfg, curEnv) : new Set<string>();
    const secrets: Record<string, string | undefined> = {};
    const earlyErr = mutate(toml, secrets, curEnv);
    if (typeof earlyErr === "string") return { ok: false, error: earlyErr };

    const nextEnvMap = { ...curEnv };
    for (const [k, v] of Object.entries(secrets)) {
      if (v === undefined) delete nextEnvMap[k];
      else nextEnvMap[k] = v;
    }

    const nextConfig = `${stringifyToml(toml).trimEnd()}\n`;
    let validated: RhoConfig;
    try {
      validated = validateConfig(nextConfig, nextEnvMap, deps.configFile);
      validateWebStartup(validated.web);
    } catch (e) {
      return { ok: false, error: errMsg(e) };
    }

    const existingEnv = readConfigText(deps.envFile) ?? "";
    const hasEnvChanges = Object.keys(secrets).length > 0;
    const nextEnvText = hasEnvChanges ? renderEnv(existingEnv, secrets) : existingEnv;

    writeConfig({
      configFile: deps.configFile,
      envFile: deps.envFile,
      config: nextConfig,
      env: nextEnvText,
    });

    for (const [k, v] of Object.entries(secrets)) {
      if (v === undefined) delete deps.env[k];
      else deps.env[k] = v;
    }

    if (opts.syncModelsJson) {
      await writeModelsJson(deps.agentDir, validated.providers, validated.models);
    }

    let appliedLive: string[] = [];
    if (!prevCfg) {
      pendingRestart.add("config");
    } else {
      const allKeys = [...new Set([...configChanges(prevCfg, validated), ...envChanges(curEnv, nextEnvMap)])].sort();
      if (allKeys.length > 0) {
        const keyVars = new Set([...prevKeyVars, ...builtinKeyVars(validated, nextEnvMap)]);
        const { live, restart } = classifyChanges(allKeys, (name) => keyVars.has(name));
        for (const k of restart) pendingRestart.add(k);
        if (deps.onConfigChanged) {
          if (live.length > 0) {
            try {
              const { failed } = await deps.onConfigChanged(validated, live, nextEnvMap);
              const failedSet = new Set(failed.map((f) => f.key));
              for (const f of failed) {
                pendingRestart.add(f.key);
                log.warn(`live config apply failed for ${f.key}: ${f.error}`, "web");
              }
              appliedLive = live.map((l) => l.key).filter((k) => !failedSet.has(k));
            } catch (e) {
              log.warn(`live config hook threw: ${errMsg(e)}`, "web");
              for (const l of live) pendingRestart.add(l.key);
            }
          }
        } else {
          for (const l of live) pendingRestart.add(l.key);
        }
      }
    }
    return { ok: true, snapshot: buildSnapshot(appliedLive) };
  }

  const handleSettings2 = deps.settings2
    ? createSettings2Handler({
        ...deps.settings2,
        agentDir: deps.agentDir,
        configFile: deps.configFile,
        envFile: deps.envFile,
        env: deps.env,
        updateApprovalConfig: async (mode, policy) => {
          const res = await applyUpdate((toml) => {
            const ap = ensureTable(toml, "approval");
            ap.mode = mode;
            ap.policy = policy;
          });
          return res.ok ? { ok: true, data: res.snapshot } : res;
        },
      })
    : undefined;

  return async function handleSettingsApi(ctx: WebRequestContext): Promise<Response | undefined> {
    const { req, url } = ctx;

    if (handleSettings2) {
      const s2 = await handleSettings2(ctx);
      if (s2) return s2;
    }

    // The pickers' lists: `?refresh=1` fetches them again first; otherwise a stale list is refreshed first.
    if (url.pathname === "/api/models" && req.method === "GET") {
      const providers = deps.catalog ? await deps.catalog.fresh({ force: url.searchParams.get("refresh") === "1" }) : [];
      return json({ providers });
    }

    if (url.pathname === "/api/models/decisions" && req.method === "GET") {
      const providers = deps.catalog?.decisionModels
        ? await deps.catalog.decisionModels({ force: url.searchParams.get("refresh") === "1" })
        : [];
      return json({ providers });
    }

    if (url.pathname === "/api/settings" && req.method === "GET") {
      try {
        return json(buildSnapshot());
      } catch (e) {
        return json({ error: errMsg(e) }, 500);
      }
    }

    if (url.pathname === "/api/settings/platforms" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as {
        discord?: {
          enabled?: unknown;
          ownerId?: unknown;
          channels?: unknown;
          homeChannel?: unknown;
          tokenEnv?: unknown;
          tokenValue?: unknown;
        } | null;
        telegram?: {
          enabled?: unknown;
          ownerId?: unknown;
          chats?: unknown;
          homeChannel?: unknown;
          tokenEnv?: unknown;
          tokenValue?: unknown;
        } | null;
        slack?: {
          enabled?: unknown;
          ownerId?: unknown;
          channels?: unknown;
          homeChannel?: unknown;
          botTokenEnv?: unknown;
          botTokenValue?: unknown;
          appTokenEnv?: unknown;
          appTokenValue?: unknown;
        } | null;
        matrix?: {
          enabled?: unknown;
          homeserver?: unknown;
          ownerId?: unknown;
          rooms?: unknown;
          homeChannel?: unknown;
          accessTokenEnv?: unknown;
          accessTokenValue?: unknown;
        } | null;
        qq?: {
          enabled?: unknown;
          appId?: unknown;
          ownerId?: unknown;
          groupOwnerIds?: unknown;
          groups?: unknown;
          homeChannel?: unknown;
          appSecretEnv?: unknown;
          appSecretValue?: unknown;
        } | null;
        a2a?: {
          enabled?: unknown;
          name?: unknown;
          description?: unknown;
          idleOffloadDays?: unknown;
          tokenEnv?: unknown;
          tokenValue?: unknown;
        } | null;
      } | null;
      if (!body || typeof body !== "object") return json({ error: "Invalid JSON" }, 400);

      const res = await applyUpdate((toml, secrets) => {
        const platforms = ensureTable(toml, "platforms");
        if (body.discord === null) {
          delete platforms.discord;
        } else if (body.discord !== undefined) {
          const dc = ensureTable(platforms, "discord");
          dc.enabled = typeof body.discord.enabled === "boolean" ? body.discord.enabled : true;
          if (typeof body.discord.ownerId === "string") dc.owner_id = body.discord.ownerId.trim();
          if (Array.isArray(body.discord.channels)) {
            dc.channels = body.discord.channels.map((c) => String(c).trim()).filter(Boolean);
          }
          if (typeof body.discord.homeChannel === "string") {
            const home = body.discord.homeChannel.trim();
            if (home) dc.home_channel = home;
            else delete dc.home_channel;
          }
          const tokenEnv =
            typeof body.discord.tokenEnv === "string" && body.discord.tokenEnv.trim()
              ? body.discord.tokenEnv.trim()
              : "DISCORD_BOT_TOKEN";
          dc.token_env = tokenEnv;
          if (typeof body.discord.tokenValue === "string" && body.discord.tokenValue !== "") {
            secrets[tokenEnv] = body.discord.tokenValue;
          }
        }
        if (body.telegram === null) {
          delete platforms.telegram;
        } else if (body.telegram !== undefined) {
          const tg = ensureTable(platforms, "telegram");
          tg.enabled = typeof body.telegram.enabled === "boolean" ? body.telegram.enabled : true;
          if (typeof body.telegram.ownerId === "string") tg.owner_id = body.telegram.ownerId.trim();
          if (Array.isArray(body.telegram.chats)) {
            tg.chats = body.telegram.chats.map((c) => String(c).trim()).filter(Boolean);
          }
          if (typeof body.telegram.homeChannel === "string") {
            const home = body.telegram.homeChannel.trim();
            if (home) tg.home_channel = home;
            else delete tg.home_channel;
          }
          const tokenEnv =
            typeof body.telegram.tokenEnv === "string" && body.telegram.tokenEnv.trim()
              ? body.telegram.tokenEnv.trim()
              : "TELEGRAM_BOT_TOKEN";
          tg.token_env = tokenEnv;
          if (typeof body.telegram.tokenValue === "string" && body.telegram.tokenValue !== "") {
            secrets[tokenEnv] = body.telegram.tokenValue;
          }
        }
        if (body.slack === null) {
          delete platforms.slack;
        } else if (body.slack !== undefined) {
          const sl = ensureTable(platforms, "slack");
          sl.enabled = typeof body.slack.enabled === "boolean" ? body.slack.enabled : true;
          if (typeof body.slack.ownerId === "string") sl.owner_id = body.slack.ownerId.trim();
          if (Array.isArray(body.slack.channels)) {
            sl.channels = body.slack.channels.map((c) => String(c).trim()).filter(Boolean);
          }
          if (typeof body.slack.homeChannel === "string") {
            const home = body.slack.homeChannel.trim();
            if (home) sl.home_channel = home;
            else delete sl.home_channel;
          }
          const botTokenEnv =
            typeof body.slack.botTokenEnv === "string" && body.slack.botTokenEnv.trim()
              ? body.slack.botTokenEnv.trim()
              : "SLACK_BOT_TOKEN";
          sl.bot_token_env = botTokenEnv;
          if (typeof body.slack.botTokenValue === "string" && body.slack.botTokenValue !== "") {
            secrets[botTokenEnv] = body.slack.botTokenValue;
          }
          const appTokenEnv =
            typeof body.slack.appTokenEnv === "string" && body.slack.appTokenEnv.trim()
              ? body.slack.appTokenEnv.trim()
              : "SLACK_APP_TOKEN";
          sl.app_token_env = appTokenEnv;
          if (typeof body.slack.appTokenValue === "string" && body.slack.appTokenValue !== "") {
            secrets[appTokenEnv] = body.slack.appTokenValue;
          }
        }
        if (body.matrix === null) {
          delete platforms.matrix;
        } else if (body.matrix !== undefined) {
          const mx = ensureTable(platforms, "matrix");
          mx.enabled = typeof body.matrix.enabled === "boolean" ? body.matrix.enabled : true;
          if (typeof body.matrix.homeserver === "string") mx.homeserver = body.matrix.homeserver.trim();
          if (typeof body.matrix.ownerId === "string") mx.owner_id = body.matrix.ownerId.trim();
          if (Array.isArray(body.matrix.rooms)) {
            mx.rooms = body.matrix.rooms.map((r) => String(r).trim()).filter(Boolean);
          }
          if (typeof body.matrix.homeChannel === "string") {
            const home = body.matrix.homeChannel.trim();
            if (home) mx.home_channel = home;
            else delete mx.home_channel;
          }
          const accessTokenEnv =
            typeof body.matrix.accessTokenEnv === "string" && body.matrix.accessTokenEnv.trim()
              ? body.matrix.accessTokenEnv.trim()
              : "MATRIX_ACCESS_TOKEN";
          mx.access_token_env = accessTokenEnv;
          if (typeof body.matrix.accessTokenValue === "string" && body.matrix.accessTokenValue !== "") {
            secrets[accessTokenEnv] = body.matrix.accessTokenValue;
          }
        }
        if (body.qq === null) {
          delete platforms.qq;
        } else if (body.qq !== undefined) {
          const qv = body.qq;
          if (typeof qv !== "object" || Array.isArray(qv)) return "qq must be an object";
          const qq = ensureTable(platforms, "qq");
          qq.enabled = typeof qv.enabled === "boolean" ? qv.enabled : true;
          if (typeof qv.appId === "string") qq.app_id = qv.appId.trim();
          if (typeof qv.ownerId === "string") {
            const owner = qv.ownerId.trim();
            if (owner) qq.owner_id = owner;
            else delete qq.owner_id;
          }
          if (Array.isArray(qv.groupOwnerIds)) {
            qq.group_owner_ids = qv.groupOwnerIds.map((id) => String(id).trim()).filter(Boolean);
          }
          if (Array.isArray(qv.groups)) {
            qq.groups = qv.groups.map((id) => String(id).trim()).filter(Boolean);
          }
          if (typeof qv.homeChannel === "string") {
            const home = qv.homeChannel.trim();
            if (home) qq.home_channel = home;
            else delete qq.home_channel;
          }
          const appSecretEnv = typeof qv.appSecretEnv === "string" && qv.appSecretEnv.trim()
            ? qv.appSecretEnv.trim()
            : "QQ_APP_SECRET";
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(appSecretEnv)) {
            return "app_secret_env must be a valid environment variable name";
          }
          qq.app_secret_env = appSecretEnv;
          delete qq.app_secret;
          if (typeof qv.appSecretValue === "string" && qv.appSecretValue !== "") {
            secrets[appSecretEnv] = qv.appSecretValue;
          }
        }
        if (body.a2a === null) {
          delete platforms.a2a;
        } else if (body.a2a !== undefined) {
          const sv = body.a2a;
          if (typeof sv !== "object" || Array.isArray(sv)) return "a2a must be an object";
          const a2a = ensureTable(platforms, "a2a");
          a2a.enabled = typeof sv.enabled === "boolean" ? sv.enabled : true;
          if (typeof sv.name === "string") a2a.name = sv.name.trim() || "rho";
          if (typeof sv.description === "string") a2a.description = sv.description;
          const days = typeof sv.idleOffloadDays === "number" ? sv.idleOffloadDays : 30;
          if (!Number.isInteger(days) || days < 0) return "idle_offload_days must be a non-negative integer";
          a2a.idle_offload_days = days;
          const tokenEnv = typeof sv.tokenEnv === "string" && sv.tokenEnv.trim() ? sv.tokenEnv.trim() : "RHO_A2A_TOKEN";
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) return "token_env must be a valid environment variable name";
          a2a.token_env = tokenEnv;
          if (typeof sv.tokenValue === "string" && sv.tokenValue !== "") secrets[tokenEnv] = sv.tokenValue;
        }
        if (Object.keys(platforms).length === 0) delete toml.platforms;
      });

      if (!res.ok) return json({ error: res.error }, 400);
      return json(res.snapshot);
    }

    if (url.pathname === "/api/settings/acp" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as { agents?: unknown } | null;
      if (!body || !Array.isArray(body.agents)) return json({ error: "agents must be a list" }, 400);
      const agentsBody = body.agents;
      const res = await applyUpdate((toml) => {
        const agents: TomlObj = {};
        for (const raw of agentsBody) {
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "each ACP agent must be an object";
          const a = raw as Record<string, unknown>;
          const name = typeof a.name === "string" ? a.name.trim() : "";
          const command = typeof a.command === "string" ? a.command.trim() : "";
          if (!name || name === "__proto__" || name === "constructor" || name === "prototype") return "each ACP agent needs a name";
          if (!command) return `ACP agent ${name} needs a command`;
          const args = Array.isArray(a.args) ? a.args.filter((x): x is string => typeof x === "string") : [];
          const cwd = typeof a.cwd === "string" ? a.cwd.trim() : "";
          const env: TomlObj = {};
          if (a.env && typeof a.env === "object" && !Array.isArray(a.env)) {
            for (const [k, v] of Object.entries(a.env as Record<string, unknown>)) {
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return `ACP agent ${name}: invalid env variable ${k}`;
              if (typeof v !== "string") return `ACP agent ${name}: env ${k} must be a string`;
              env[k] = v;
            }
          }
          agents[name] = {
            command,
            ...(args.length ? { args } : {}),
            ...(cwd ? { cwd } : {}),
            ...(Object.keys(env).length ? { env } : {}),
          };
        }
        if (Object.keys(agents).length) {
          const acp = ensureTable(toml, "acp");
          acp.agents = agents;
        } else {
          delete toml.acp;
        }
      });
      return res.ok ? json(res.snapshot) : json({ error: res.error }, 400);
    }

    if (url.pathname === "/api/settings/a2a" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as { agents?: unknown } | null;
      if (!body || body.agents === undefined) return json({ error: "Invalid JSON" }, 400);
      const agentsBody = body.agents;
      const res = await applyUpdate((toml, secrets) => {
        if (agentsBody !== undefined) {
          if (!Array.isArray(agentsBody)) return "agents must be a list";
          const agents: TomlObj = {};
          const existing = ((toml.a2a && typeof toml.a2a === "object" && !Array.isArray(toml.a2a) ? toml.a2a : {}) as TomlObj).agents;
          const existingAgents = (existing && typeof existing === "object" && !Array.isArray(existing) ? existing : {}) as TomlObj;
          for (const raw of agentsBody) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "each A2A agent must be an object";
            const a = raw as Record<string, unknown>;
            const name = typeof a.name === "string" ? a.name.trim() : "";
            const url = typeof a.url === "string" ? a.url.trim() : "";
            if (!name || name === "__proto__" || name === "constructor" || name === "prototype") return "each A2A agent needs a name";
            if (!url) return `A2A agent ${name} needs a url`;
            const tokenRef = typeof a.tokenRef === "string" ? a.tokenRef.trim() : "";
            if (tokenRef && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(tokenRef)) {
              return `A2A agent ${name}: token must be a \${VAR} reference`;
            }
            const prior = existingAgents[name];
            const priorToken = prior && typeof prior === "object" && !Array.isArray(prior) && typeof (prior as TomlObj).token === "string"
              ? (prior as TomlObj).token as string
              : undefined;
            const tokenValue = typeof a.tokenValue === "string" ? a.tokenValue : "";
            if (tokenRef && tokenValue) {
              const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(tokenRef);
              if (m) secrets[m[1]!] = tokenValue;
            }
            agents[name] = {
              url,
              ...(tokenRef ? { token: tokenRef } : priorToken ? { token: priorToken } : {}),
            };
          }
          if (Object.keys(agents).length) {
            const a2a = ensureTable(toml, "a2a");
            a2a.agents = agents;
          } else {
            delete toml.a2a;
          }
        }
      });
      return res.ok ? json(res.snapshot) : json({ error: res.error }, 400);
    }

    if (url.pathname === "/api/settings/general" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as {
        timezone?: unknown;
        runs?: Record<string, unknown>;
        sessions?: Record<string, unknown>;
        goal?: Record<string, unknown>;
        log?: Record<string, unknown>;
        experimental?: Record<string, unknown>;
        search?: { provider?: unknown; baseUrl?: unknown; apiKeyEnv?: unknown; apiKeyValue?: unknown };
      } | null;
      if (!body) return json({ error: "Invalid JSON" }, 400);

      const res = await applyUpdate((toml, secrets) => {
        if (typeof body.timezone === "string" && body.timezone.trim()) {
          const gen = ensureTable(toml, "general");
          gen.timezone = body.timezone.trim();
        }
        if (body.runs) {
          const runs = ensureTable(toml, "runs");
          if (typeof body.runs.maxTurns === "number") runs.max_turns = body.runs.maxTurns;
          if (typeof body.runs.maxMinutes === "number") runs.max_minutes = body.runs.maxMinutes;
          if (typeof body.runs.progressEvery === "number") runs.progress_every = body.runs.progressEvery;
          if (typeof body.runs.progress === "string") runs.progress = body.runs.progress;
          if (typeof body.runs.cleanupProgress === "boolean") runs.cleanup_progress = body.runs.cleanupProgress;
          if (typeof body.runs.busyInput === "string") runs.busy_input = body.runs.busyInput;
          if (typeof body.runs.autoResume === "boolean") runs.auto_resume = body.runs.autoResume;
        }
        if (body.sessions) {
          const sess = ensureTable(toml, "sessions");
          if (typeof body.sessions.idleDisposeMinutes === "number") {
            sess.idle_dispose_minutes = body.sessions.idleDisposeMinutes;
          }
          if (typeof body.sessions.compactAt === "number") {
            sess.compact_at = body.sessions.compactAt;
            delete sess.compact_at_tokens;
          }
        }
        if (body.goal) {
          const g = ensureTable(toml, "goal");
          if (typeof body.goal.maxRounds === "number") g.max_rounds = body.goal.maxRounds;
          if (typeof body.goal.maxHours === "number") g.max_hours = body.goal.maxHours;
        }
        if (body.log) {
          const lg = ensureTable(toml, "log");
          if (typeof body.log.level === "string") lg.level = body.log.level;
          if (typeof body.log.maxSizeMb === "number") lg.max_size_mb = body.log.maxSizeMb;
          if (typeof body.log.keep === "number") lg.keep = body.log.keep;
        }
        if (body.experimental) {
          const exp = ensureTable(toml, "experimental");
          if (typeof body.experimental.approvalDecision === "boolean") {
            exp.approval_decision = body.experimental.approvalDecision;
          }
        }
        if (body.search) {
          const prov = typeof body.search.provider === "string" ? body.search.provider.trim() : "off";
          if (prov === "off" || prov === "") {
            delete toml.search;
          } else {
            const search = ensureTable(toml, "search");
            search.provider = prov;
            if (typeof body.search.baseUrl === "string" && body.search.baseUrl.trim()) {
              search.base_url = body.search.baseUrl.trim();
            } else {
              delete search.base_url;
            }
            const keyEnv = typeof body.search.apiKeyEnv === "string" ? body.search.apiKeyEnv.trim() : "";
            if (keyEnv) {
              search.api_key_env = keyEnv;
              if (typeof body.search.apiKeyValue === "string" && body.search.apiKeyValue !== "") {
                secrets[keyEnv] = body.search.apiKeyValue;
              }
            } else {
              delete search.api_key_env;
            }
          }
        }
      });

      if (!res.ok) return json({ error: res.error }, 400);
      return json(res.snapshot);
    }

    if (url.pathname === "/api/settings/roles" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as {
        roles?: Record<string, string | { model: string; fallback?: string[] }>;
      } | null;
      if (!body || !body.roles || typeof body.roles !== "object") {
        return json({ error: "roles map is required" }, 400);
      }
      const nextRoles: TomlObj = {};
      for (const [name, entry] of Object.entries(body.roles)) {
        const cleanName = name.trim();
        if (!cleanName) continue;
        if (typeof entry === "string") {
          const m = entry.trim();
          if (m) nextRoles[cleanName] = m;
        } else if (entry && typeof entry === "object") {
          const m = typeof entry.model === "string" ? entry.model.trim() : "";
          const fb = Array.isArray(entry.fallback)
            ? entry.fallback.map((x) => String(x).trim()).filter(Boolean)
            : [];
          if (!m) return json({ error: `Role "${cleanName}" requires a model` }, 400);
          nextRoles[cleanName] = fb.length ? { model: m, fallback: fb } : m;
        }
      }

      const res = await applyUpdate((toml) => {
        toml.roles = nextRoles;
      });
      if (!res.ok) return json({ error: res.error }, 400);
      return json(res.snapshot);
    }

    if (url.pathname === "/api/settings/providers" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as {
        providers?: Record<string, { baseUrl?: string; api?: string; apiKeyEnv?: string }>;
        models?: Record<string, { contextWindow?: number; vision?: boolean }>;
        secrets?: Record<string, string>;
      } | null;
      if (!body) return json({ error: "Invalid JSON" }, 400);

      const res = await applyUpdate(
        (toml, secrets) => {
          if (body.providers !== undefined) {
            const existingProviders =
              toml.providers && typeof toml.providers === "object" && !Array.isArray(toml.providers)
                ? (toml.providers as Record<string, unknown>)
                : {};
            const nextProviders: TomlObj = {};
            for (const [id, p] of Object.entries(body.providers)) {
              const cleanId = id.trim();
              if (!cleanId) continue;
              const prev = existingProviders[cleanId];
              const entry: TomlObj =
                prev && typeof prev === "object" && !Array.isArray(prev) ? { ...(prev as TomlObj) } : {};
              if (p.baseUrl !== undefined) {
                if (p.baseUrl.trim()) entry.base_url = p.baseUrl.trim();
                else delete entry.base_url;
              }
              if (p.api !== undefined) {
                if (p.api.trim()) entry.api = p.api.trim();
                else delete entry.api;
              }
              if (p.apiKeyEnv !== undefined) {
                if (p.apiKeyEnv.trim()) entry.api_key_env = p.apiKeyEnv.trim();
                else delete entry.api_key_env;
              }
              if (Object.keys(entry).length > 0) nextProviders[cleanId] = entry;
            }
            if (Object.keys(nextProviders).length > 0) toml.providers = nextProviders;
            else delete toml.providers;
          }

          if (body.models !== undefined) {
            const nextModels: TomlObj = {};
            for (const [ref, m] of Object.entries(body.models)) {
              const cleanRef = ref.trim();
              if (!cleanRef) continue;
              const entry: TomlObj = {};
              if (typeof m.contextWindow === "number" && m.contextWindow > 0) {
                entry.context_window = m.contextWindow;
              }
              if (typeof m.vision === "boolean") {
                entry.vision = m.vision;
              }
              nextModels[cleanRef] = entry;
            }
            if (Object.keys(nextModels).length > 0) toml.models = nextModels;
            else delete toml.models;
          }

          if (body.secrets) {
            for (const [envName, val] of Object.entries(body.secrets)) {
              const key = envName.trim();
              if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
                return `Invalid environment variable name "${key}"`;
              }
              if (typeof val === "string" && val !== "") {
                secrets[key] = val;
              }
            }
          }
        },
        { syncModelsJson: true },
      );

      if (!res.ok) return json({ error: res.error }, 400);
      return json(res.snapshot);
    }

    if (url.pathname === "/api/settings/providers/remove" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { id?: unknown } | null;
      const id = typeof body?.id === "string" ? body.id.trim() : "";
      const view = buildSnapshot().providers.builtins.find((b) => b.id === id);
      if (!view) return json({ error: `"${id}" is not a built-in provider` }, 400);
      if (view.credentialStored) {
        try {
          await deps.runtime.logout(id);
        } catch (e) {
          return json({ error: `Could not clear the credential pi stored for ${view.name}: ${errMsg(e)}` }, 400);
        }
      }
      const configText = readConfigText(deps.configFile) ?? "";
      const toml = (configText.trim() ? parseToml(configText) : {}) as TomlObj;
      const hasOverride = isTomlTable(toml.providers) && toml.providers[id] !== undefined;
      const fileKey = view.keySource === "file" ? view.apiKeyEnv : undefined;
      // Logging out alone changes neither config.toml nor the env file, so it needs no restart.
      if (!hasOverride && !fileKey) return json(buildSnapshot());
      const res = await applyUpdate(
        (t, secrets) => {
          if (isTomlTable(t.providers)) {
            delete t.providers[id];
            if (Object.keys(t.providers).length === 0) delete t.providers;
          }
          if (fileKey) secrets[fileKey] = undefined;
        },
        { syncModelsJson: true },
      );
      if (!res.ok) return json({ error: res.error }, 400);
      return json(res.snapshot);
    }

    if (url.pathname === "/api/settings/web" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as {
        enabled?: unknown;
        listen?: unknown;
        trustedLan?: unknown;
        trustedProxies?: unknown;
        hosts?: unknown;
        username?: unknown;
        password?: unknown;
        clearCredentials?: unknown;
      } | null;
      if (!body) return json({ error: "Invalid JSON" }, 400);

      let credentialsChanged = false;
      const res = await applyUpdate((toml, secrets, curEnv) => {
        const web = ensureTable(toml, "web");
        if (typeof body.enabled === "boolean") web.enabled = body.enabled;
        if (typeof body.listen === "string" && body.listen.trim()) web.listen = body.listen.trim();
        if (Array.isArray(body.trustedLan)) {
          web.trusted_lan = body.trustedLan.map((x) => String(x).trim()).filter(Boolean);
        }
        if (Array.isArray(body.trustedProxies)) {
          web.trusted_proxies = body.trustedProxies.map((x) => String(x).trim()).filter(Boolean);
        }
        if (Array.isArray(body.hosts)) {
          web.hosts = body.hosts.map((x) => String(x).trim()).filter(Boolean);
        }

        if (body.clearCredentials === true) {
          secrets.RHO_WEB_USER = undefined;
          secrets.RHO_WEB_PASSWORD = undefined;
          credentialsChanged = Boolean(curEnv.RHO_WEB_USER || curEnv.RHO_WEB_PASSWORD);
        } else {
          const u = typeof body.username === "string" ? body.username : "";
          const p = typeof body.password === "string" ? body.password : "";
          if (u && p) {
            secrets.RHO_WEB_USER = u;
            secrets.RHO_WEB_PASSWORD = p;
            credentialsChanged = u !== curEnv.RHO_WEB_USER || p !== curEnv.RHO_WEB_PASSWORD;
          } else if (u && !p) {
            if (!curEnv.RHO_WEB_PASSWORD) return "Password is required when setting RHO_WEB_USER";
            secrets.RHO_WEB_USER = u;
            credentialsChanged = u !== curEnv.RHO_WEB_USER;
          } else if (!u && p) {
            if (!curEnv.RHO_WEB_USER) return "Username is required when setting RHO_WEB_PASSWORD";
            secrets.RHO_WEB_PASSWORD = p;
            credentialsChanged = p !== curEnv.RHO_WEB_PASSWORD;
          }
        }
      });

      if (!res.ok) return json({ error: res.error }, 400);
      if (credentialsChanged) {
        deps.webSessions?.revokeAll();
        deps.onWebCredentialsChanged?.();
      }
      return json(res.snapshot);
    }

    if (url.pathname === "/api/settings/oauth/start" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { provider?: unknown } | null;
      if (!body || typeof body.provider !== "string" || !body.provider.trim()) {
        return json({ error: "provider is required" }, 400);
      }
      const started = oauth.start(deps.runtime, body.provider.trim());
      if ("error" in started) return json(started, 400);
      return json(started);
    }

    if (url.pathname.startsWith("/api/settings/oauth/") && req.method === "GET") {
      const id = decodeParam(url.pathname.slice("/api/settings/oauth/".length));
      if (id === undefined) return json({ error: "Invalid OAuth session id" }, 400);
      const state = oauth.get(id);
      if (!state) return json({ error: "OAuth session not found" }, 404);
      return json(state);
    }

    if (
      url.pathname.startsWith("/api/settings/oauth/") &&
      url.pathname.endsWith("/answer") &&
      req.method === "POST"
    ) {
      const id = decodeParam(
        url.pathname.slice("/api/settings/oauth/".length, -"/answer".length),
      );
      if (id === undefined) return json({ error: "Invalid OAuth session id" }, 400);
      const body = (await req.json().catch(() => null)) as {
        promptId?: unknown;
        value?: unknown;
        cancel?: unknown;
      } | null;
      if (!body || typeof body.promptId !== "string") {
        return json({ error: "promptId is required" }, 400);
      }
      const accepted = oauth.answer(id, body.promptId, {
        value: body.value,
        cancel: body.cancel === true,
      });
      if (!accepted) return json({ error: "Prompt is no longer active" }, 409);
      return json({ ok: true, state: oauth.get(id) });
    }

    if (url.pathname === "/api/system/restart" && req.method === "POST") {
      // A restart waits for running work to finish; a second click meanwhile must not queue another one.
      if (deps.onRestart && !restarting) {
        restarting = true;
        const trigger = deps.onRestart;
        setTimeout(() => {
          trigger().catch((e) => {
            restarting = false;
            log.error(`restart failed: ${errMsg(e)}`, "web");
          });
        }, 25);
      }
      return json({ ok: true, bootId });
    }

    return undefined;
  };
}
