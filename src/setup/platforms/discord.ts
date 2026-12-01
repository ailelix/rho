import { parseChannels, parseOwnerId, validateChannels, validateEnvName } from "../steps.ts";
import type { PlatformSetupModule } from "./types.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function validateDiscordHome(v: string): string | undefined {
  const t = v.trim();
  if (!t || t === "dm" || /^\d+$/.test(t)) return undefined;
  return 'enter "dm", a Discord channel ID (digits), or leave empty';
}

export const discordSetup: PlatformSetupModule = {
  name: "discord",
  label: "Discord",
  hint: "bot token + user ID",
  tokenEnvNames(table) {
    return [asString(table.token_env) ?? "DISCORD_BOT_TOKEN"];
  },
  async ask(current, ctx) {
    const secrets: Record<string, string> = {};
    const curChannels = asStrings(current.channels).join(", ");
    const curTokenEnv = asString(current.token_env) ?? "DISCORD_BOT_TOKEN";
    const curHome = asString(current.home_channel) ?? "";
    const curOwner = asString(current.owner_id);

    const ownerId = await ctx.q(
      async () => ctx.prompts.text({
        message: "Your Discord user ID (the only account rho answers)",
        ...(curOwner ? { initial: curOwner } : {}),
        validate: (v) => (parseOwnerId(v) ? undefined : "a Discord user ID is 17 to 20 digits"),
      }),
      curOwner,
    );
    const channels = await ctx.q(
      async () => ctx.prompts.text({
        message: "Channels rho answers without being mentioned (IDs, comma separated; empty for none)",
        initial: curChannels,
        validate: validateChannels,
      }),
      curChannels,
    );
    const homeChannel = await ctx.q(
      async () => ctx.prompts.text({
        message: 'Home channel for rho notices ("dm", a channel ID, or empty for none)',
        initial: curHome,
        validate: validateDiscordHome,
      }),
      curHome,
    );
    const tokenEnv = await ctx.q(
      async () => ctx.prompts.text({
        message: "Environment variable holding the bot token",
        initial: curTokenEnv,
        validate: validateEnvName,
      }),
      curTokenEnv,
    );
    let token: string | undefined;
    if (ownerId !== undefined && tokenEnv && ctx.interactive && !ctx.env[tokenEnv]) {
      token = ctx.need(await ctx.prompts.secret({
        message: `Paste the bot token for ${tokenEnv} (Enter to set it later)`,
      }));
    }
    if (ownerId !== undefined && tokenEnv) {
      const home = (homeChannel ?? "").trim();
      const config: Record<string, unknown> = {
        enabled: typeof current.enabled === "boolean" ? current.enabled : true,
        token_env: tokenEnv,
        owner_id: parseOwnerId(ownerId) ?? ownerId,
        channels: parseChannels(channels ?? ""),
        home_channel: home || undefined,
      };
      if (token) secrets[tokenEnv] = token;
      return { config, secrets };
    }
    return { secrets };
  },
};
