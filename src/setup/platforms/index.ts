import { discordSetup } from "./discord.ts";
import { matrixSetup } from "./matrix.ts";
import { qqSetup } from "./qq.ts";
import { slackSetup } from "./slack.ts";
import { telegramSetup } from "./telegram.ts";
import type { PlatformSetupModule } from "./types.ts";

export type { PlatformSetupContext, PlatformSetupModule, PlatformSetupResult } from "./types.ts";

/** Messaging platforms configured by `rho setup`, in presentation order. */
export const SETUP_PLATFORMS: readonly PlatformSetupModule[] = [discordSetup, telegramSetup, slackSetup, matrixSetup, qqSetup];
