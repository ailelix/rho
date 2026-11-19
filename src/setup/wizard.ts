/**
 * The setup interview: the spec's six steps in order, every default taken from the current config, and one
 * atomic write at the end. Cancelling anywhere writes nothing.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parse as parseToml } from "smol-toml";
import { ConfigError, parseConfig, type RhoConfig } from "../config/load.ts";
import { resolveRoles } from "../models/roles.ts";
import { loginProvider, type Prompts } from "./login.ts";
import { defaultRoles, modelChoices, parseChannels, parseMcpServer, parseOwnerId, providerChoices, systemTimezone } from "./steps.ts";
import {
  defaultConfigPath, readConfigText, renderConfig, renderEnv, validateConfig, writeSetup, type McpAnswer, type SetupAnswers,
} from "./write.ts";

export interface SetupIo {
  env: Record<string, string | undefined>;
  prompts: Prompts;
  stderr(line: string): void;
  /** The exec path, used only to pick a default config location (the same rule serve reads by). */
  execPath?: string;
  /** The model runtime, for login and the model list; absent in `--yes`. */
  runtime?: ModelRuntime;
}

export interface Collected { config: string; env: string; configFile: string; envFile: string; mcp?: { file: string; text: string } }

type Table = Record<string, unknown>;

/** A cancelled prompt anywhere in the interview. */
class Cancelled extends Error {}

const asTable = (v: unknown): Table => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Table) : {});

/** The current config, parsed. A file that would not load is refused before any question is asked. */
function currentConfig(text: string | undefined, env: Record<string, string | undefined>, configFile: string): { doc: Table; cfg?: RhoConfig } {
  if (!text?.trim()) return { doc: {} };
  try {
    parseToml(text);
  } catch (e) {
    throw new ConfigError(`${configFile} is not valid TOML: ${(e as Error).message}. Fix it, or move it aside, before running rho setup.`);
  }
  let cfg: RhoConfig;
  try {
    cfg = parseConfig(text, { ...env }, configFile);
  } catch (e) {
    // A bot token that is not set yet is the wizard's whole reason to run: it asks for one.
    if (e instanceof ConfigError && /is not set \(discord\.token_env\)/.test(e.message)) {
      const doc = parseToml(text) as Table;
      const discord = asTable(doc.discord);
      const tokenEnv = typeof discord.token_env === "string" ? discord.token_env : "DISCORD_BOT_TOKEN";
      cfg = parseConfig(text, { ...env, [tokenEnv]: "not-set-yet" }, configFile);
      resolveRoles(cfg.roles);
      return { doc, cfg };
    }
    throw e;
  }
  resolveRoles(cfg.roles);
  return { doc: parseToml(text) as Table, cfg };
}

/**
 * The whole interview. Returns the files it would write, or undefined when the owner cancels.
 * With `interactive: false` every question takes its default and nothing is prompted (the `--yes` path).
 */
export async function collect(io: SetupIo, o: { interactive?: boolean } = {}): Promise<Collected | undefined> {
  const interactive = o.interactive ?? true;
  const configFile = defaultConfigPath(io.env, io.execPath ?? process.execPath);
  const existing = readConfigText(configFile);
  const { doc, cfg } = currentConfig(existing, io.env, configFile);
  const envFile = join(dirname(configFile), ".env");
  const answers: SetupAnswers = {};
  const secrets: Record<string, string | undefined> = {};

  /**
   * Asks when interactive and returns the answer; a cancelled prompt (`undefined`) cancels the interview, which
   * is why this returns `string` and not `string | undefined`. Non-interactive runs take the fallback unasked.
   */
  const q = async (ask: () => Promise<string | undefined>, fallback?: string): Promise<string | undefined> => {
    if (!interactive) return fallback;
    const answer = await ask();
    if (answer === undefined) throw new Cancelled();
    return answer;
  };
  /** A required answer; cancelling throws. */
  const need = (v: string | undefined): string => {
    if (v === undefined) throw new Cancelled();
    return v;
  };

  try {
    // 1. Provider and models.
    const providers = io.runtime ? providerChoices(io.runtime) : [];
    const providerIds = Object.keys(asTable(doc.providers));
    const currentProvider = cfg ? providers.map((p) => p.id).find((id) => id === providerIds[0]) : undefined;
    if (io.runtime && providers.length) {
      const providerId = await q(
        async () => io.prompts.select({
          message: "Which provider should rho use?",
          options: providers.map((p) => ({ value: p.id, label: `${p.name}${p.configured ? " (configured)" : ""}`, hint: p.auth === "oauth" ? "browser sign-in" : "API key" })),
          ...(currentProvider ? { initial: currentProvider } : {}),
        }),
        currentProvider ?? providers.find((p) => p.configured)?.id ?? providers[0]!.id,
      );
      const provider = providers.find((p) => p.id === providerId);
      if (provider) {
        if (!provider.configured && interactive) {
          const result = await loginProvider({ runtime: io.runtime, provider: provider.id, prompts: io.prompts });
          if (result === "no-login") {
            const key = need(await io.prompts.secret({ message: `Paste ${provider.name}'s API key (it goes into .env)` }));
            const varName = need(await io.prompts.text({
              message: "Environment variable to store it in",
              initial: `${provider.id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
            }));
            secrets[varName] = key;
            answers.provider = { id: provider.id, apiKeyEnv: varName };
          } else if (result !== "ok") {
            io.prompts.note(`${provider.name} was not set up; rho will use whatever credentials .env already has.`);
          }
        }
        const models = modelChoices(io.runtime, provider.id);
        if (models.length) {
          const current = cfg?.roles.default?.model;
          const model = await q(
            async () => io.prompts.select({
              message: "Which model should be the default?",
              options: models.map((m) => ({ value: m, label: m })),
              ...(current && models.includes(current) ? { initial: current } : {}),
            }),
            current && models.includes(current) ? current : models[0]!,
          );
          const smol = await q(
            async () => io.prompts.select({
              message: "Which model for the small jobs (titles, compaction)?",
              options: models.map((m) => ({ value: m, label: m })),
              initial: model,
            }),
            model,
          );
          const prior = cfg ? Object.fromEntries(Object.entries(cfg.roles).map(([n, r]) => [n, r.model])) : defaultRoles(model!, smol!);
          answers.roles = { ...prior, default: model!, smol: smol! };
        }
      }
    }

    // 2. Discord.
    const discord = asTable(doc.discord);
    const ownerId = await q(
      async () => io.prompts.text({
        message: "Your Discord user ID (the only account rho answers)",
        ...(typeof discord.owner_id === "string" ? { initial: discord.owner_id } : {}),
        validate: (v) => (parseOwnerId(v) ? undefined : "a Discord user ID is 17 to 20 digits"),
      }),
      typeof discord.owner_id === "string" ? discord.owner_id : undefined,
    );
    const channels = await q(
      async () => io.prompts.text({
        message: "Channels rho answers without being mentioned (IDs, comma separated; empty for none)",
        initial: Array.isArray(discord.channels) ? (discord.channels as string[]).join(", ") : "",
      }),
      Array.isArray(discord.channels) ? (discord.channels as string[]).join(", ") : "",
    );
    const tokenEnv = await q(
      async () => io.prompts.text({
        message: "Environment variable holding the bot token",
        initial: typeof discord.token_env === "string" ? discord.token_env : "DISCORD_BOT_TOKEN",
      }),
      typeof discord.token_env === "string" ? discord.token_env : "DISCORD_BOT_TOKEN",
    );
    if (ownerId !== undefined && tokenEnv) {
      answers.discord = {
        tokenEnv,
        ownerId: parseOwnerId(ownerId) ?? ownerId,
        channels: parseChannels(channels ?? ""),
      };
      if (interactive && !io.env[tokenEnv]) {
        const token = await io.prompts.secret({ message: `Paste the bot token for ${tokenEnv}` });
        if (token !== undefined) secrets[tokenEnv] = token;
      }
    }

    // 3. Time zone.
    const tz = await q(
      async () => io.prompts.text({ message: "Time zone (IANA name)", initial: cfg?.timezone ?? systemTimezone(io.env) }),
      cfg?.timezone ?? systemTimezone(io.env),
    );
    if (tz) answers.timezone = tz;

    // 4. Approval.
    const mode = await q(
      async () => (await io.prompts.select({
        message: "Who decides when the agent wants to do something risky?",
        options: [
          { value: "ask", label: "I do (rho asks me)", hint: "the safe default" },
          { value: "auto", label: "The approval role decides, and asks me when unsure" },
        ],
        initial: cfg?.approval.mode ?? "ask",
      })),
      cfg?.approval.mode ?? "ask",
    );
    if (mode === "ask" || mode === "auto") {
      let policy = cfg?.approval.mode === "auto" && mode === "auto" ? cfg.approval.policy : "";
      if (interactive && mode === "auto") {
        policy = (await q(async () => io.prompts.text({ message: "Extra guidance for the approval role (optional)", initial: policy }), policy)) ?? "";
      }
      answers.approval = { mode, ...(policy ? { policy } : {}) };
    }

    // 5. MCP servers.
    const servers: McpAnswer[] = [];
    if (interactive) {
      for (;;) {
        const line = need(await io.prompts.text({
          message: "Add an MCP server as `name: command args` (empty to finish)",
          placeholder: "docs: npx -y @modelcontextprotocol/server-filesystem .",
        }));
        if (!line.trim()) break;
        const parsed = parseMcpServer(line);
        if (!parsed) {
          io.prompts.note("That is not `name: command args`; try again.");
          continue;
        }
        const trusted = await io.prompts.confirm({ message: `Trust ${parsed.name}? Its calls then skip approval.`, initial: false });
        if (trusted === undefined) throw new Cancelled();
        servers.push({ ...parsed, ...(trusted ? { trusted: true } : {}) });
      }
    }
    if (servers.length) {
      answers.mcp = servers;
      const trustedNow = servers.filter((s) => s.trusted).map((s) => s.name);
      if (trustedNow.length) {
        answers.approval = {
          mode: answers.approval?.mode ?? cfg?.approval.mode ?? "ask",
          ...(answers.approval?.policy !== undefined ? { policy: answers.approval.policy } : {}),
          trustedMcp: [...new Set([...(cfg?.approval.trustedMcp ?? []), ...trustedNow])],
        };
      }
    }

    // 6. Write.
    const config = renderConfig(existing, answers);
    const envText = renderEnv(readConfigText(envFile), secrets);
    try {
      validateConfig(config, { ...io.env, ...secrets }, configFile);
    } catch (e) {
      // A non-interactive run with nothing to go on has no model to name; say so instead of writing a broken file.
      if (!interactive && e instanceof ConfigError && /roles\.default is required/.test(e.message)) {
        throw new ConfigError("nothing to write yet: run `rho setup` and pick a model, or add [roles] to config.toml first");
      }
      throw e;
    }
    const mcp = servers.length
      ? { file: join(cfg?.paths.dataDir ?? join(dirname(configFile), "data"), "agent", "mcp.json"), text: renderMcp(servers) }
      : undefined;
    return { config, env: envText, configFile, envFile, ...(mcp ? { mcp } : {}) };
  } catch (e) {
    if (e instanceof Cancelled) return undefined;
    throw e;
  }
}

/** pi's `agent/mcp.json`: the `mcpServers` shape other MCP clients share. */
function renderMcp(servers: McpAnswer[]): string {
  const doc = { mcpServers: Object.fromEntries(servers.map((s) => [s.name, { command: s.command, ...(s.args?.length ? { args: s.args } : {}) }])) };
  return `${JSON.stringify(doc, null, 2)}\n`;
}

/** Runs the interview and writes; the exit code `rho setup` returns. */
export async function setup(io: SetupIo, o: { interactive?: boolean } = {}): Promise<number> {
  let collected: Collected | undefined;
  try {
    collected = await collect(io, o);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.stderr(`rho: ${e.message}`);
      return 1;
    }
    throw e;
  }
  if (!collected) {
    io.prompts.info("Nothing was written.");
    return 1;
  }
  writeSetup({ dir: dirname(collected.configFile), config: collected.config, env: collected.env });
  if (collected.mcp) {
    mkdirSync(dirname(collected.mcp.file), { recursive: true });
    const merged = existsSync(collected.mcp.file)
      ? mergeMcp(readFileSync(collected.mcp.file, "utf8"), collected.mcp.text)
      : collected.mcp.text;
    writeFileSync(collected.mcp.file, merged);
  }
  io.prompts.info(`Wrote ${collected.configFile} and ${collected.envFile}. Start rho with: rho serve`);
  return 0;
}

/** The new servers added to whatever an existing mcp.json already had. */
export function mergeMcp(existing: string, added: string): string {
  const parse = (t: string): Table => {
    try {
      return asTable(JSON.parse(t));
    } catch (e) {
      throw new ConfigError(`mcp.json is not valid JSON: ${(e as Error).message}`);
    }
  };
  const before = asTable(parse(existing).mcpServers);
  const after = asTable(parse(added).mcpServers);
  return `${JSON.stringify({ ...parse(existing), mcpServers: { ...before, ...after } }, null, 2)}\n`;
}
