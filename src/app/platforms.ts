import { ConfigError } from "../config/error.ts";
import type { RhoConfig } from "../config/load.ts";
import type { PlatformsConfig } from "../config/platforms.ts";
import type { CronStore } from "../cron/store.ts";
import type { CommandRegistry } from "../gateway/commands.ts";
import type { Platform } from "../gateway/platform.ts";
import { DiscordPlatform } from "../platforms/discord/platform.ts";
import { MatrixPlatform } from "../platforms/matrix/platform.ts";
import { QqPlatform } from "../platforms/qq/platform.ts";
import type { TranscribeAudio } from "../platforms/shared/attachments.ts";
import { SlackPlatform } from "../platforms/slack/platform.ts";
import { TelegramPlatform } from "../platforms/telegram/platform.ts";

export interface PlatformDeps {
  commands: CommandRegistry;
  inbox: string;
  isNewPlace(key: string): boolean;
  cronStore: CronStore;
  secretTimeoutMs: number | (() => number);
  dataDir: string;
  transcribe?: TranscribeAudio;
}

/** Verifies every enabled messaging platform has its required token(s) set. */
export function checkPlatformTokens(platforms: PlatformsConfig): void {
  if (platforms.discord?.enabled && !platforms.discord.token) {
    throw new ConfigError(`${platforms.discord.tokenEnv} is not set (platforms.discord.token_env)`);
  }
  if (platforms.telegram?.enabled && !platforms.telegram.token) {
    throw new ConfigError(`${platforms.telegram.tokenEnv} is not set (platforms.telegram.token_env)`);
  }
  if (platforms.slack?.enabled) {
    if (!platforms.slack.botToken) {
      throw new ConfigError(`${platforms.slack.botTokenEnv} is not set (platforms.slack.bot_token_env)`);
    }
    if (!platforms.slack.appToken) {
      throw new ConfigError(`${platforms.slack.appTokenEnv} is not set (platforms.slack.app_token_env)`);
    }
  }
  if (platforms.matrix?.enabled && !platforms.matrix.accessToken) {
    throw new ConfigError(`${platforms.matrix.accessTokenEnv} is not set (platforms.matrix.access_token_env)`);
  }
  if (platforms.qq?.enabled && !platforms.qq.appSecret) {
    throw new ConfigError(`${platforms.qq.appSecretEnv} is not set (platforms.qq.app_secret_env)`);
  }
}

/** Builds every enabled messaging platform from config, keyed by platform name. */
export function buildPlatforms(cfg: RhoConfig, deps: PlatformDeps): Map<string, Platform> {
  checkPlatformTokens(cfg.platforms);
  const out = new Map<string, Platform>();
  if (cfg.platforms.discord?.enabled && cfg.platforms.discord.token) {
    out.set(
      "discord",
      new DiscordPlatform(
        { ...cfg.platforms.discord, token: cfg.platforms.discord.token },
        cfg.runs,
        deps.commands,
        deps.inbox,
        deps.isNewPlace,
        deps.cronStore,
        deps.secretTimeoutMs,
        deps.transcribe,
      ),
    );
  }
  if (cfg.platforms.telegram?.enabled && cfg.platforms.telegram.token) {
    out.set(
      "telegram",
      new TelegramPlatform(
        { ...cfg.platforms.telegram, token: cfg.platforms.telegram.token },
        cfg.runs,
        deps.commands,
        deps.inbox,
        deps.cronStore,
        { dataDir: deps.dataDir, ...(deps.transcribe ? { transcribe: deps.transcribe } : {}) },
      ),
    );
  }
  if (cfg.platforms.slack?.enabled && cfg.platforms.slack.botToken && cfg.platforms.slack.appToken) {
    out.set(
      "slack",
      new SlackPlatform(
        { ...cfg.platforms.slack, botToken: cfg.platforms.slack.botToken, appToken: cfg.platforms.slack.appToken },
        cfg.runs,
        deps.commands,
        deps.inbox,
        deps.cronStore,
      ),
    );
  }
  if (cfg.platforms.matrix?.enabled && cfg.platforms.matrix.accessToken) {
    out.set(
      "matrix",
      new MatrixPlatform(
        { ...cfg.platforms.matrix, accessToken: cfg.platforms.matrix.accessToken },
        cfg.runs,
        deps.commands,
        deps.inbox,
        deps.dataDir,
        deps.cronStore,
        deps.transcribe ? { transcribe: deps.transcribe } : {},
      ),
    );
  }
  if (cfg.platforms.qq?.enabled && cfg.platforms.qq.appSecret) {
    out.set(
      "qq",
      new QqPlatform(
        { ...cfg.platforms.qq, appSecret: cfg.platforms.qq.appSecret },
        cfg.runs,
        deps.commands,
        deps.inbox,
        deps.cronStore,
        { dataDir: deps.dataDir, ...(deps.transcribe ? { transcribe: deps.transcribe } : {}) },
      ),
    );
  }
  return out;
}
