import { parseChannels, validateEnvName } from "../steps.ts";
import type { PlatformSetupModule } from "./types.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function validateTelegramChats(v: string): string | undefined {
  return parseChannels(v).every((c) => /^-?\d+$/.test(c))
    ? undefined
    : "chat IDs are numbers (groups start with -), separated by commas or spaces";
}

function validateTelegramHome(v: string): string | undefined {
  const t = v.trim();
  if (!t || t === "dm" || /^-?\d+$/.test(t)) return undefined;
  return 'enter "dm", a Telegram chat ID (digits, optionally starting with -), or leave empty';
}

export const telegramSetup: PlatformSetupModule = {
  name: "telegram",
  label: "Telegram",
  hint: "BotFather token + numeric user ID",
  tokenEnvNames(table) {
    return [asString(table.token_env) ?? "TELEGRAM_BOT_TOKEN"];
  },
  async ask(current, ctx) {
    const secrets: Record<string, string> = {};
    const curChats = asStrings(current.chats).join(", ");
    const curTokenEnv = asString(current.token_env) ?? "TELEGRAM_BOT_TOKEN";
    const curOwner = asString(current.owner_id);
    const curHome = asString(current.home_channel) ?? (curOwner ? "" : "dm");

    if (ctx.interactive) {
      ctx.prompts.info("Create a bot with @BotFather (/newbot) and message @userinfobot for your numeric user ID.");
    }

    const ownerId = await ctx.q(
      async () => ctx.prompts.text({
        message: "Your Telegram user ID (digits; message @userinfobot to find it)",
        ...(curOwner ? { initial: curOwner } : {}),
        validate: (v) => (/^\d+$/.test(v.trim()) ? undefined : "a Telegram user ID is digits only"),
      }),
      curOwner,
    );
    const chats = await ctx.q(
      async () => ctx.prompts.text({
        message: "Telegram chat IDs rho answers without a mention or reply (comma separated; empty for none)",
        initial: curChats,
        validate: validateTelegramChats,
      }),
      curChats,
    );
    const homeChannel = await ctx.q(
      async () => ctx.prompts.text({
        message: 'Home channel for rho notices ("dm", a chat ID, or empty for none)',
        initial: curHome || "dm",
        validate: validateTelegramHome,
      }),
      curHome || (ownerId ? "dm" : ""),
    );
    const tokenEnv = await ctx.q(
      async () => ctx.prompts.text({
        message: "Environment variable holding the Telegram bot token",
        initial: curTokenEnv,
        validate: validateEnvName,
      }),
      curTokenEnv,
    );
    let token: string | undefined;
    if (ownerId !== undefined && tokenEnv && ctx.interactive && !ctx.env[tokenEnv]) {
      token = ctx.need(await ctx.prompts.secret({
        message: `Paste the Telegram bot token for ${tokenEnv} (Enter to set it later)`,
      }));
    }
    if (ctx.interactive) {
      ctx.prompts.info("Remember to open your bot in Telegram and send /start once so rho can message you first.");
    }
    if (ownerId !== undefined && tokenEnv) {
      const home = (homeChannel ?? "").trim();
      const config: Record<string, unknown> = {
        enabled: typeof current.enabled === "boolean" ? current.enabled : true,
        token_env: tokenEnv,
        owner_id: ownerId.trim(),
        chats: parseChannels(chats ?? ""),
        home_channel: home || undefined,
      };
      if (token) secrets[tokenEnv] = token;
      return { config, secrets };
    }
    return { secrets };
  },
};
