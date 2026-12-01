import { slackManifestJson } from "../../platforms/slack/manifest.ts";
import { parseChannels, validateEnvName } from "../steps.ts";
import type { PlatformSetupModule } from "./types.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function validateSlackHome(v: string): string | undefined {
  const t = v.trim();
  if (!t || t === "dm" || /^[CDG][A-Z0-9]+$/.test(t)) return undefined;
  return 'enter "dm", a Slack channel ID (C…, D…, or G…), or leave empty';
}

export const slackSetup: PlatformSetupModule = {
  name: "slack",
  label: "Slack",
  hint: "Socket Mode (bot + app token) + member ID",
  tokenEnvNames(table) {
    return [
      asString(table.bot_token_env) ?? "SLACK_BOT_TOKEN",
      asString(table.app_token_env) ?? "SLACK_APP_TOKEN",
    ];
  },
  async ask(current, ctx) {
    const secrets: Record<string, string> = {};
    const curBotEnv = asString(current.bot_token_env) ?? "SLACK_BOT_TOKEN";
    const curAppEnv = asString(current.app_token_env) ?? "SLACK_APP_TOKEN";
    const curOwner = asString(current.owner_id);
    const curChannels = asStrings(current.channels).join(", ");
    const curHome = asString(current.home_channel) ?? (curOwner ? "" : "dm");

    if (ctx.interactive) {
      ctx.prompts.info(
        [
          "Slack app setup steps:",
          "1. Open https://api.slack.com/apps → Create New App → From a manifest → paste the manifest below.",
          "2. Install to Workspace.",
          "3. Basic Information → App-Level Tokens → generate a token with scope `connections:write` (starts with xapp-).",
          "4. OAuth & Permissions → copy the Bot User OAuth Token (starts with xoxb-).",
          "",
          slackManifestJson(),
        ].join("\n"),
      );
    }

    const botTokenEnv = await ctx.q(
      async () => ctx.prompts.text({
        message: "Environment variable holding the Slack bot token (xoxb-…)",
        initial: curBotEnv,
        validate: validateEnvName,
      }),
      curBotEnv,
    );
    if (botTokenEnv && ctx.interactive && !ctx.env[botTokenEnv]) {
      const val = ctx.need(await ctx.prompts.secret({
        message: `Paste the Slack bot token (xoxb-…) for ${botTokenEnv} (Enter to set it later)`,
      }));
      if (val) secrets[botTokenEnv] = val;
    }

    const appTokenEnv = await ctx.q(
      async () => ctx.prompts.text({
        message: "Environment variable holding the Slack app-level token (xapp-…)",
        initial: curAppEnv,
        validate: validateEnvName,
      }),
      curAppEnv,
    );
    if (appTokenEnv && ctx.interactive && !ctx.env[appTokenEnv]) {
      const val = ctx.need(await ctx.prompts.secret({
        message: `Paste the Slack app-level token (xapp-…) for ${appTokenEnv} (Enter to set it later)`,
      }));
      if (val) secrets[appTokenEnv] = val;
    }

    const ownerId = await ctx.q(
      async () => ctx.prompts.text({
        message: "Your Slack member ID (Profile → ⋯ → Copy member ID; starts with U or W)",
        ...(curOwner ? { initial: curOwner } : {}),
        validate: (v) => (/^[UW][A-Z0-9]+$/.test(v.trim()) ? undefined : "a Slack member ID starts with U or W"),
      }),
      curOwner,
    );
    const channels = await ctx.q(
      async () => ctx.prompts.text({
        message: "Slack channel IDs rho answers without being mentioned (comma separated; empty for none)",
        initial: curChannels,
      }),
      curChannels,
    );
    const homeChannel = await ctx.q(
      async () => ctx.prompts.text({
        message: 'Home channel for rho notices ("dm", a channel ID, or empty for none)',
        initial: curHome || "dm",
        validate: validateSlackHome,
      }),
      curHome || (ownerId ? "dm" : ""),
    );

    if (ownerId !== undefined && botTokenEnv && appTokenEnv) {
      const home = (homeChannel ?? "").trim();
      const config: Record<string, unknown> = {
        enabled: typeof current.enabled === "boolean" ? current.enabled : true,
        bot_token_env: botTokenEnv,
        app_token_env: appTokenEnv,
        owner_id: ownerId.trim(),
        channels: parseChannels(channels ?? ""),
        home_channel: home || undefined,
      };
      return { config, secrets };
    }
    return { secrets };
  },
};
