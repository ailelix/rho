import { checkMatrixVersions, loginWithPassword } from "../../platforms/matrix/api.ts";
import { readMatrixState, writeMatrixState } from "../../platforms/matrix/state.ts";
import { parseChannels, validateEnvName, validateHttpUrl } from "../steps.ts";
import type { PlatformSetupModule } from "./types.ts";

const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function validateMatrixRooms(v: string): string | undefined {
  return parseChannels(v).every((r) => /^[!#][^:\s]+:\S+$/.test(r))
    ? undefined
    : "rooms must be Matrix room IDs (!id:server) or aliases (#alias:server)";
}

function validateMatrixHome(v: string): string | undefined {
  const t = v.trim();
  if (!t || t === "dm" || /^[!#][^:\s]+:\S+$/.test(t)) return undefined;
  return 'enter "dm", a room ID (!id:server), an alias (#alias:server), or leave empty';
}

export const matrixSetup: PlatformSetupModule = {
  name: "matrix",
  label: "Matrix",
  hint: "homeserver + access token (or password login), unencrypted rooms",
  tokenEnvNames(table) {
    return [asString(table.access_token_env) ?? "MATRIX_ACCESS_TOKEN"];
  },
  async ask(current, ctx) {
    const secrets: Record<string, string> = {};
    const curHs = asString(current.homeserver) ?? "";
    const curTokenEnv = asString(current.access_token_env) ?? "MATRIX_ACCESS_TOKEN";
    const curOwner = asString(current.owner_id);
    const curRooms = asStrings(current.rooms).join(", ");
    const curHome = asString(current.home_channel) ?? (curOwner ? "" : "dm");

    if (ctx.interactive) {
      ctx.prompts.info(
        "rho supports unencrypted Matrix rooms only. In Element: create a room and turn off encryption under Security & Privacy before inviting rho, or let rho create an unencrypted DM via home_channel = \"dm\".",
      );
    }

    const homeserverRaw = await ctx.q(
      async () => ctx.prompts.text({
        message: "Matrix homeserver URL (e.g. https://matrix.example.org)",
        ...(curHs ? { initial: curHs } : {}),
        placeholder: "https://matrix.org",
        validate: validateHttpUrl,
      }),
      curHs,
    );
    const homeserver = homeserverRaw?.trim().replace(/\/+$/, "");

    if (homeserver && ctx.interactive) {
      try {
        await checkMatrixVersions(homeserver);
      } catch (e) {
        ctx.prompts.note(
          `Could not reach ${homeserver}/_matrix/client/versions (${e instanceof Error ? e.message : String(e)}). Continuing anyway.`,
        );
      }
    }

    const accessTokenEnv = await ctx.q(
      async () => ctx.prompts.text({
        message: "Environment variable holding the Matrix access token",
        initial: curTokenEnv,
        validate: validateEnvName,
      }),
      curTokenEnv,
    );

    if (homeserver && accessTokenEnv && ctx.interactive && !ctx.env[accessTokenEnv]) {
      const mode = ctx.need(await ctx.prompts.select({
        message: "How should rho authenticate the Matrix bot account?",
        options: [
          { value: "token", label: "Paste an access token", hint: "written to .env" },
          { value: "password", label: "Log in once with bot username and password", hint: "password is not stored" },
          { value: "later", label: "Set the token later" },
        ],
        initial: "token",
      }));

      if (mode === "token") {
        const tok = ctx.need(await ctx.prompts.secret({
          message: `Paste the Matrix access token for ${accessTokenEnv} (Enter to set it later)`,
        }));
        if (tok) secrets[accessTokenEnv] = tok;
      } else if (mode === "password") {
        const botUser = ctx.need(await ctx.prompts.text({
          message: "Matrix bot username or MXID (e.g. @rho:example.org)",
          validate: (v) => (v.trim() ? undefined : "username is required"),
        }));
        const botPass = ctx.need(await ctx.prompts.secret({
          message: "Matrix bot password (used once to obtain a token; never written to disk)",
          validate: (v) => (v ? undefined : "password is required"),
        }));
        try {
          const loggedIn = await loginWithPassword(homeserver, botUser.trim(), botPass);
          secrets[accessTokenEnv] = loggedIn.accessToken;
          const prev = readMatrixState(ctx.dataDir);
          writeMatrixState(ctx.dataDir, {
            ...prev,
            userId: loggedIn.userId,
            ...(loggedIn.deviceId ? { deviceId: loggedIn.deviceId } : {}),
          });
          ctx.prompts.info(`Logged in as ${loggedIn.userId}${loggedIn.deviceId ? ` (device ${loggedIn.deviceId})` : ""}.`);
        } catch (e) {
          ctx.prompts.note(`Matrix login failed: ${e instanceof Error ? e.message : String(e)}. You can set ${accessTokenEnv} in .env later.`);
        }
      }
    }

    const ownerId = await ctx.q(
      async () => ctx.prompts.text({
        message: "Your Matrix user ID (MXID, e.g. @you:example.org)",
        ...(curOwner ? { initial: curOwner } : {}),
        validate: (v) => (/^@[^:\s]+:\S+$/.test(v.trim()) ? undefined : "enter a full MXID like @user:server"),
      }),
      curOwner,
    );
    const rooms = await ctx.q(
      async () => ctx.prompts.text({
        message: "Matrix rooms rho answers without being mentioned (!id:server or #alias:server, comma separated; empty for none)",
        initial: curRooms,
        validate: validateMatrixRooms,
      }),
      curRooms,
    );
    const homeChannel = await ctx.q(
      async () => ctx.prompts.text({
        message: 'Home channel for rho notices ("dm", a room ID/alias, or empty for none)',
        initial: curHome || "dm",
        validate: validateMatrixHome,
      }),
      curHome || (ownerId ? "dm" : ""),
    );

    if (homeserver && ownerId !== undefined && accessTokenEnv) {
      const home = (homeChannel ?? "").trim();
      const config: Record<string, unknown> = {
        enabled: typeof current.enabled === "boolean" ? current.enabled : true,
        homeserver,
        access_token_env: accessTokenEnv,
        owner_id: ownerId.trim(),
        rooms: parseChannels(rooms ?? ""),
        home_channel: home || undefined,
      };
      return { config, secrets };
    }
    return { secrets };
  },
};
