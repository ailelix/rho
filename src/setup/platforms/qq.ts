import { parseChannels, validateEnvName } from "../steps.ts";
import type { PlatformSetupModule } from "./types.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const required = (v: string): string | undefined => (v.trim() ? undefined : "a non-empty value is required");

export const qqSetup: PlatformSetupModule = {
  name: "qq",
  label: "QQ",
  hint: "official bot AppID + AppSecret + owner openid",
  tokenEnvNames(table) {
    return [asString(table.app_secret_env) ?? "QQ_APP_SECRET"];
  },
  async ask(current, ctx) {
    const secrets: Record<string, string> = {};
    const curAppId = asString(current.app_id);
    const curOwner = asString(current.owner_id);
    const curGroupOwners = asStrings(current.group_owner_ids).join(", ");
    const curGroups = asStrings(current.groups).join(", ");
    const existing = Object.keys(current).length > 0;
    const curHome = asString(current.home_channel) ?? (existing ? "" : "dm");
    const curSecretEnv = asString(current.app_secret_env) ?? "QQ_APP_SECRET";

    if (ctx.interactive) {
      ctx.prompts.info("Create an official bot at https://q.qq.com/, then copy its AppID and AppSecret. QQ uses WebSocket; no callback URL is needed.");
      ctx.prompts.info("Leave your openid empty if you do not know it yet: rho then answers no one, and logs the user_openid, member_openid and group_openid of whoever messages the bot ('ignored C2C/group message from non-owner').");
    }

    const appId = await ctx.q(
      async () => ctx.prompts.text({
        message: "QQ bot AppID",
        ...(curAppId ? { initial: curAppId } : {}),
        validate: required,
      }),
      curAppId,
    );
    const ownerId = await ctx.q(
      async () => ctx.prompts.text({
        message: "Your QQ C2C user_openid (empty if you do not know it yet; rho logs it when you message the bot)",
        ...(curOwner ? { initial: curOwner } : {}),
      }),
      curOwner,
    );
    const groupOwnerIds = await ctx.q(
      async () => ctx.prompts.text({
        message: "Your QQ group member_openids (comma separated; empty for none)",
        initial: curGroupOwners,
      }),
      curGroupOwners,
    );
    const groups = await ctx.q(
      async () => ctx.prompts.text({
        message: "QQ group openids rho answers without an @mention (comma separated; empty for none)",
        initial: curGroups,
      }),
      curGroups,
    );
    const homeChannel = await ctx.q(
      async () => ctx.prompts.text({
        message: 'Home channel for rho notices ("dm", a group openid, or empty for none)',
        initial: curHome,
      }),
      existing ? curHome : (ownerId ? "dm" : ""),
    );
    const appSecretEnv = await ctx.q(
      async () => ctx.prompts.text({
        message: "Environment variable holding the QQ AppSecret",
        initial: curSecretEnv,
        validate: validateEnvName,
      }),
      curSecretEnv,
    );
    let appSecret: string | undefined;
    if (appId !== undefined && appSecretEnv && ctx.interactive && !ctx.env[appSecretEnv]) {
      appSecret = ctx.need(await ctx.prompts.secret({
        message: `Paste the QQ AppSecret for ${appSecretEnv} (Enter to set it later)`,
      }));
    }
    if (appId !== undefined && appSecretEnv) {
      const home = (homeChannel ?? "").trim();
      const owner = (ownerId ?? "").trim();
      const config: Record<string, unknown> = {
        enabled: typeof current.enabled === "boolean" ? current.enabled : true,
        app_id: appId.trim(),
        app_secret_env: appSecretEnv,
        app_secret: undefined,
        owner_id: owner || undefined,
        group_owner_ids: parseChannels(groupOwnerIds ?? ""),
        groups: parseChannels(groups ?? ""),
        home_channel: home || undefined,
      };
      if (appSecret) secrets[appSecretEnv] = appSecret;
      return { config, secrets };
    }
    return { secrets };
  },
};
