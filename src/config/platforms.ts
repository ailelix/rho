import { ConfigError } from "./error.ts";

export const PLATFORM_NAMES = ["discord", "telegram", "slack", "matrix", "qq", "a2a"] as const;
export type PlatformName = (typeof PLATFORM_NAMES)[number];

export interface BasePlatformConfig {
  enabled: boolean;
  ownerId: string;
  /** Where rho posts its own notices (the shutdown notice): "dm" or a platform place id. */
  homeChannel?: string;
}

export interface DiscordConfig extends BasePlatformConfig {
  tokenEnv: string;
  token?: string;
  channels: string[];
}

export interface TelegramConfig extends BasePlatformConfig {
  tokenEnv: string;
  token?: string;
  /** Chat IDs answered without a mention or reply (groups are negative numbers, kept as strings). */
  chats: string[];
}

export interface SlackConfig extends BasePlatformConfig {
  botTokenEnv: string;
  botToken?: string;
  appTokenEnv: string;
  appToken?: string;
  channels: string[];
}

export interface MatrixConfig extends BasePlatformConfig {
  homeserver: string;
  accessTokenEnv: string;
  accessToken?: string;
  /** Room IDs (`!…`) or aliases (`#…`) answered without a mention. */
  rooms: string[];
}

export interface QqConfig extends Omit<BasePlatformConfig, "ownerId"> {
  /** The owner's C2C user_openid. QQ shows it only once the owner messages the bot, so it may be unset at first. */
  ownerId?: string;
  appId: string;
  appSecretEnv: string;
  appSecret?: string;
  /** Group member_openids accepted as the owner, in addition to ownerId. */
  groupOwnerIds: string[];
  /** Group openids answered without an @mention. */
  groups: string[];
}

/** The inbound A2A endpoint. It has no owner or home channel of its own and mounts on the WebUI server. */
export interface A2aPlatformConfig {
  enabled: boolean;
  tokenEnv: string;
  token?: string;
  name: string;
  description: string;
  /** Offload a peer session idle this many days; 0 keeps it. */
  idleOffloadDays: number;
}

export interface PlatformsConfig {
  discord?: DiscordConfig;
  telegram?: TelegramConfig;
  slack?: SlackConfig;
  matrix?: MatrixConfig;
  qq?: QqConfig;
  a2a?: A2aPlatformConfig;
}

type Env = Record<string, string | undefined>;
type Table = Record<string, unknown>;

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

function bool(v: unknown, key: string, dflt: boolean): boolean {
  if (v === undefined) return dflt;
  if (typeof v !== "boolean") throw new ConfigError(`${key} must be true or false`);
  return v;
}

function count(v: unknown, key: string, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0) throw new ConfigError(`${key} must be a non-negative integer`);
  return v;
}

function parseDiscord(raw: unknown, env: Env): DiscordConfig {
  const d = table(raw, "platforms.discord");
  const enabled = bool(d.enabled, "platforms.discord.enabled", true);
  const tokenEnv = str(d.token_env, "platforms.discord.token_env") ?? "DISCORD_BOT_TOKEN";
  const ownerId = str(d.owner_id, "platforms.discord.owner_id");
  if (!ownerId || !/^\d+$/.test(ownerId)) {
    throw new ConfigError("platforms.discord.owner_id must be a string of digits");
  }
  const token = env[tokenEnv];
  const homeChannel = str(d.home_channel, "platforms.discord.home_channel");
  if (homeChannel !== undefined && homeChannel !== "dm" && !/^\d+$/.test(homeChannel)) {
    throw new ConfigError('platforms.discord.home_channel must be "dm" or a channel id (a string of digits)');
  }
  return {
    enabled,
    tokenEnv,
    ...(token ? { token } : {}),
    ownerId,
    channels: strList(d.channels, "platforms.discord.channels"),
    ...(homeChannel !== undefined ? { homeChannel } : {}),
  };
}

function parseTelegram(raw: unknown, env: Env): TelegramConfig {
  const t = table(raw, "platforms.telegram");
  const enabled = bool(t.enabled, "platforms.telegram.enabled", true);
  const tokenEnv = str(t.token_env, "platforms.telegram.token_env") ?? "TELEGRAM_BOT_TOKEN";
  const ownerId = str(t.owner_id, "platforms.telegram.owner_id");
  if (!ownerId || !/^\d+$/.test(ownerId)) {
    throw new ConfigError("platforms.telegram.owner_id must be a Telegram user ID (digits)");
  }
  const chats = strList(t.chats, "platforms.telegram.chats");
  for (const [i, id] of chats.entries()) {
    if (!/^-?\d+$/.test(id)) {
      throw new ConfigError(`platforms.telegram.chats[${i}] must be a Telegram chat ID (digits, optionally starting with -)`);
    }
  }
  const homeChannel = str(t.home_channel, "platforms.telegram.home_channel");
  if (homeChannel !== undefined && homeChannel !== "dm" && !/^-?\d+$/.test(homeChannel)) {
    throw new ConfigError('platforms.telegram.home_channel must be "dm" or a Telegram chat ID');
  }
  const token = env[tokenEnv];
  return {
    enabled,
    tokenEnv,
    ...(token ? { token } : {}),
    ownerId,
    chats,
    ...(homeChannel !== undefined ? { homeChannel } : {}),
  };
}

function parseSlack(raw: unknown, env: Env): SlackConfig {
  const s = table(raw, "platforms.slack");
  const enabled = bool(s.enabled, "platforms.slack.enabled", true);
  const botTokenEnv = str(s.bot_token_env, "platforms.slack.bot_token_env") ?? "SLACK_BOT_TOKEN";
  const appTokenEnv = str(s.app_token_env, "platforms.slack.app_token_env") ?? "SLACK_APP_TOKEN";
  const ownerId = str(s.owner_id, "platforms.slack.owner_id");
  if (!ownerId || !/^[UW][A-Z0-9]+$/.test(ownerId)) {
    throw new ConfigError("platforms.slack.owner_id must be a Slack member ID (starting with U or W)");
  }
  const channels = strList(s.channels, "platforms.slack.channels");
  const homeChannel = str(s.home_channel, "platforms.slack.home_channel");
  if (homeChannel !== undefined && homeChannel !== "dm" && !/^[CDG][A-Z0-9]+$/.test(homeChannel)) {
    throw new ConfigError('platforms.slack.home_channel must be "dm" or a Slack channel ID (starting with C, D, or G)');
  }
  const botToken = env[botTokenEnv];
  const appToken = env[appTokenEnv];
  return {
    enabled,
    botTokenEnv,
    ...(botToken ? { botToken } : {}),
    appTokenEnv,
    ...(appToken ? { appToken } : {}),
    ownerId,
    channels,
    ...(homeChannel !== undefined ? { homeChannel } : {}),
  };
}

function parseMatrix(raw: unknown, env: Env): MatrixConfig {
  const m = table(raw, "platforms.matrix");
  const enabled = bool(m.enabled, "platforms.matrix.enabled", true);
  const rawHs = str(m.homeserver, "platforms.matrix.homeserver");
  if (!rawHs) throw new ConfigError("platforms.matrix.homeserver is required");
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawHs);
  } catch {
    throw new ConfigError("platforms.matrix.homeserver must be a valid http:// or https:// URL");
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new ConfigError("platforms.matrix.homeserver must be a valid http:// or https:// URL");
  }
  const homeserver = rawHs.replace(/\/+$/, "");

  const accessTokenEnv = str(m.access_token_env, "platforms.matrix.access_token_env") ?? "MATRIX_ACCESS_TOKEN";
  const ownerId = str(m.owner_id, "platforms.matrix.owner_id");
  if (!ownerId || !/^@[^:\s]+:\S+$/.test(ownerId)) {
    throw new ConfigError("platforms.matrix.owner_id must be a Matrix user ID (@user:server)");
  }
  const rooms = strList(m.rooms, "platforms.matrix.rooms");
  for (const [i, r] of rooms.entries()) {
    if (!/^[!#][^:\s]+:\S+$/.test(r)) {
      throw new ConfigError(`platforms.matrix.rooms[${i}] must be a Matrix room ID (!id:server) or alias (#alias:server)`);
    }
  }
  const homeChannel = str(m.home_channel, "platforms.matrix.home_channel");
  if (homeChannel !== undefined && homeChannel !== "dm" && !/^[!#][^:\s]+:\S+$/.test(homeChannel)) {
    throw new ConfigError('platforms.matrix.home_channel must be "dm", a room ID (!id:server), or an alias (#alias:server)');
  }
  const accessToken = env[accessTokenEnv];
  return {
    enabled,
    homeserver,
    accessTokenEnv,
    ...(accessToken ? { accessToken } : {}),
    ownerId,
    rooms,
    ...(homeChannel !== undefined ? { homeChannel } : {}),
  };
}

function parseQq(raw: unknown, env: Env): QqConfig {
  const q = table(raw, "platforms.qq");
  const enabled = bool(q.enabled, "platforms.qq.enabled", true);
  const appId = str(q.app_id, "platforms.qq.app_id");
  if (!appId) throw new ConfigError("platforms.qq.app_id is required and must be a non-empty string");
  const appSecretEnv = str(q.app_secret_env, "platforms.qq.app_secret_env") ?? "QQ_APP_SECRET";
  if (q.app_secret !== undefined) {
    throw new ConfigError("platforms.qq.app_secret is not supported; use app_secret_env and keep the secret in .env");
  }
  // An empty owner_id means "not known yet", as setup and the WebUI may write before the owner messages the bot.
  const ownerId = q.owner_id === "" ? undefined : str(q.owner_id, "platforms.qq.owner_id")?.trim();
  const homeChannel = str(q.home_channel, "platforms.qq.home_channel");
  const appSecret = env[appSecretEnv];
  return {
    enabled,
    appId,
    appSecretEnv,
    ...(appSecret ? { appSecret } : {}),
    ...(ownerId ? { ownerId } : {}),
    groupOwnerIds: strList(q.group_owner_ids, "platforms.qq.group_owner_ids"),
    groups: strList(q.groups, "platforms.qq.groups"),
    ...(homeChannel !== undefined ? { homeChannel } : {}),
  };
}

function parseA2a(raw: unknown, env: Env): A2aPlatformConfig {
  const a = table(raw, "platforms.a2a");
  const tokenEnv = str(a.token_env, "platforms.a2a.token_env") ?? "RHO_A2A_TOKEN";
  const token = env[tokenEnv];
  return {
    enabled: bool(a.enabled, "platforms.a2a.enabled", true),
    tokenEnv,
    ...(token ? { token } : {}),
    name: str(a.name, "platforms.a2a.name") ?? "rho",
    description: str(a.description, "platforms.a2a.description") ?? "rho's personal agent",
    idleOffloadDays: count(a.idle_offload_days, "platforms.a2a.idle_offload_days", 30),
  };
}

export function parsePlatforms(raw: unknown, env: Env): PlatformsConfig {
  if (raw === undefined) return {};
  const t = table(raw, "platforms");
  const out: PlatformsConfig = {};
  for (const [name, val] of Object.entries(t)) {
    if (name === "discord") {
      out.discord = parseDiscord(val, env);
    } else if (name === "telegram") {
      out.telegram = parseTelegram(val, env);
    } else if (name === "slack") {
      out.slack = parseSlack(val, env);
    } else if (name === "matrix") {
      out.matrix = parseMatrix(val, env);
    } else if (name === "qq") {
      out.qq = parseQq(val, env);
    } else if (name === "a2a") {
      out.a2a = parseA2a(val, env);
    } else {
      throw new ConfigError(`unknown platform "platforms.${name}"; known platforms: ${PLATFORM_NAMES.join(", ")}`);
    }
  }
  return out;
}

/** Every token environment variable of every configured platform, enabled or not. */
export function platformSecretEnvNames(p: PlatformsConfig): string[] {
  const names: string[] = [];
  if (p.discord) names.push(p.discord.tokenEnv);
  if (p.telegram) names.push(p.telegram.tokenEnv);
  if (p.slack) names.push(p.slack.botTokenEnv, p.slack.appTokenEnv);
  if (p.matrix) names.push(p.matrix.accessTokenEnv);
  if (p.qq) names.push(p.qq.appSecretEnv);
  if (p.a2a) names.push(p.a2a.tokenEnv);
  return names;
}

/** True when at least one configured messaging platform is enabled. */
export function hasEnabledPlatform(p: PlatformsConfig): boolean {
  return Boolean(p.discord?.enabled || p.telegram?.enabled || p.slack?.enabled || p.matrix?.enabled || p.qq?.enabled || p.a2a?.enabled);
}
