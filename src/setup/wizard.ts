/**
 * The setup interview: the spec's six steps in order, every default taken from the current config, and one
 * atomic write at the end. Cancelling anywhere writes nothing. The wizard keeps every setting it does not ask about
 * and drops comments (it rewrites the file).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigError, loadDotenv, parseConfig, type RhoConfig } from "../config/load.ts";
import { parseModelRef, type ModelRef } from "../models/ref.ts";
import { KNOWN_ROLES, resolveRoles } from "../models/roles.ts";
import { loginProvider, type Prompts } from "./login.ts";
import {
  defaultRoles, modelChoices, modelLevels, parseChannels, parseMcpServer, parseOwnerId, providerChoices, systemTimezone,
  validateChannels, validateEnvName, validateTimezone,
} from "./steps.ts";
import {
  defaultConfigPath, readConfigText, renderConfig, renderEnv, validateConfig, writeSetup, type SetupAnswers,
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

export interface Collected {
  config: string;
  env: string;
  configFile: string;
  envFile: string;
  mcp?: { file: string; text: string };
  /** The bot token variable when neither the environment, `.env` nor an answer provides it. */
  tokenMissing?: string;
}

type Table = Record<string, unknown>;

/** A cancelled prompt anywhere in the interview. */
class Cancelled extends Error {}

const asTable = (v: unknown): Table => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Table) : {});
const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** An error in a value the wizard itself asks about: the owner repairs it by answering, so it does not refuse the run. */
const REPAIRABLE = /roles\.default is required|general\.timezone|discord\.(token_env|owner_id|channels)|approval\.mode|approval\.policy|approval\.trusted_mcp/;

/** The document without the values the wizard asks about, with a stand-in default role: what is left must load. */
function withoutAsked(doc: Table): Table {
  const d: Table = { ...doc };
  delete d.roles;
  delete d.discord;
  const general = { ...asTable(d.general) };
  delete general.timezone;
  if (d.general !== undefined) d.general = general;
  const approval = { ...asTable(d.approval) };
  for (const k of ["mode", "policy", "trusted_mcp"]) delete approval[k];
  if (d.approval !== undefined) d.approval = approval;
  d.roles = { default: "x/y" };
  return d;
}

/**
 * The current config. `doc` is the raw TOML, which every default is read from. `cfg` is the config minus what the
 * wizard asks about (paths, providers, models, the rest): it has to load, so a file that is broken somewhere the
 * wizard does not ask about is refused before any question. A value the wizard asks about (roles, time zone, Discord,
 * approval mode) may be missing or wrong: the owner repairs it by answering.
 */
export function currentConfig(text: string | undefined, env: Record<string, string | undefined>, configFile: string): { doc: Table; cfg: RhoConfig } {
  let doc: Table = {};
  if (text?.trim()) {
    try {
      doc = parseToml(text) as Table;
    } catch (e) {
      throw new ConfigError(`${configFile} is not valid TOML: ${(e as Error).message}. Fix it, or move it aside, before running rho setup.`);
    }
    const tokenEnv = asString(asTable(doc.discord).token_env) ?? "DISCORD_BOT_TOKEN";
    try {
      // A bot token that is not set yet is the wizard's whole reason to run: it asks for one.
      resolveRoles(parseConfig(text, { ...env, [tokenEnv]: env[tokenEnv] ?? "not-set-yet" }, configFile).roles);
    } catch (e) {
      if (!(e instanceof ConfigError) || !REPAIRABLE.test(e.message)) throw e;
    }
  }
  return { doc, cfg: parseConfig(stringifyToml(withoutAsked(doc)), { ...env }, configFile) };
}

/** The path of pi's `agent/mcp.json` under a data dir. */
export const mcpPath = (dataDir: string): string => join(dataDir, "agent", "mcp.json");

function parseMcpFile(text: string | undefined, file: string): Table {
  if (!text?.trim()) return {};
  try {
    return asTable(JSON.parse(text));
  } catch (e) {
    throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}. Fix it, or move it aside, before running rho setup.`);
  }
}

const safeRef = (s: string | undefined): ModelRef | undefined => {
  if (!s || s.startsWith("@")) return undefined;
  try {
    return parseModelRef(s);
  } catch {
    return undefined;
  }
};
const roleModel = (v: unknown): string | undefined => asString(v) ?? asString(asTable(v).model);

const CUSTOM = "__custom__";
const TYPE_REF = "__type__";

/**
 * The whole interview. Returns the files it would write, or undefined when the owner cancels.
 * With `interactive: false` every question takes its default and nothing is prompted (the `--yes` path).
 */
export async function collect(io: SetupIo, o: { interactive?: boolean } = {}): Promise<Collected | undefined> {
  const interactive = o.interactive ?? true;
  const configFile = defaultConfigPath(io.env, io.execPath ?? process.execPath);
  const envFile = join(dirname(configFile), ".env");
  // The .env beside the config counts: it is where the wizard itself puts a token. A variable already set wins.
  const env: Record<string, string | undefined> = { ...io.env };
  loadDotenv(envFile, env);
  const existing = readConfigText(configFile);
  const { doc, cfg } = currentConfig(existing, env, configFile);
  const mcpFile = mcpPath(cfg.paths.dataDir);
  const mcpDoc = parseMcpFile(existsSync(mcpFile) ? readFileSync(mcpFile, "utf8") : undefined, mcpFile);
  const answers: SetupAnswers = {};
  const secrets: Record<string, string | undefined> = {};

  /**
   * Asks when interactive and returns the answer; a cancelled prompt (`undefined`) cancels the interview.
   * Non-interactive runs take the fallback unasked.
   */
  const q = async (ask: () => Promise<string | undefined>, fallback?: string): Promise<string | undefined> => {
    if (!interactive) return fallback;
    const answer = await ask();
    if (answer === undefined) throw new Cancelled();
    return answer;
  };
  /** A prompt's answer; cancelling throws. */
  const need = <T>(v: T | undefined): T => {
    if (v === undefined) throw new Cancelled();
    return v;
  };

  const docRoles = asTable(doc.roles);
  const curDefault = roleModel(docRoles.default);
  const curSmol = roleModel(docRoles.smol);
  const changedRoles: Record<string, string> = {};

  try {
    // 1. Provider and models.
    if (interactive && io.runtime) await providerStep(io.runtime);

    // Without a default model the config cannot load: say so now, not after the last question.
    if (!(changedRoles.default ?? curDefault)) {
      throw new ConfigError(interactive
        ? "nothing to write yet: there is no default model. Pick a provider that lists models, or set roles.default in config.toml"
        : "nothing to write yet: there is no default model. Run `rho setup` without --yes to pick one");
    }

    // 2. Discord.
    const discord = asTable(doc.discord);
    const curChannels = asStrings(discord.channels).join(", ");
    const curTokenEnv = asString(discord.token_env) ?? "DISCORD_BOT_TOKEN";
    const ownerId = await q(
      async () => io.prompts.text({
        message: "Your Discord user ID (the only account rho answers)",
        ...(asString(discord.owner_id) ? { initial: asString(discord.owner_id)! } : {}),
        validate: (v) => (parseOwnerId(v) ? undefined : "a Discord user ID is 17 to 20 digits"),
      }),
      asString(discord.owner_id),
    );
    const channels = await q(
      async () => io.prompts.text({
        message: "Channels rho answers without being mentioned (IDs, comma separated; empty for none)",
        initial: curChannels,
        validate: validateChannels,
      }),
      curChannels,
    );
    const tokenEnv = await q(
      async () => io.prompts.text({ message: "Environment variable holding the bot token", initial: curTokenEnv, validate: validateEnvName }),
      curTokenEnv,
    );
    if (ownerId !== undefined && tokenEnv) {
      answers.discord = { tokenEnv, ownerId: parseOwnerId(ownerId) ?? ownerId, channels: parseChannels(channels ?? "") };
      // Asked only when no token is set in the environment or the .env beside the config; empty leaves it for later.
      if (interactive && !env[tokenEnv]) {
        const token = need(await io.prompts.secret({ message: `Paste the bot token for ${tokenEnv} (Enter to set it later)` }));
        if (token) secrets[tokenEnv] = token;
      }
    }
    const tokenMissing = tokenEnv && !env[tokenEnv] && !secrets[tokenEnv] ? tokenEnv : undefined;

    // 3. Time zone.
    const docTz = asString(asTable(doc.general).timezone);
    const tzDefault = docTz && !validateTimezone(docTz) ? docTz : systemTimezone(env);
    const tz = await q(
      async () => io.prompts.text({ message: "Time zone (IANA name)", initial: tzDefault, validate: validateTimezone }),
      tzDefault,
    );
    if (tz) answers.timezone = tz;

    // 4. Approval.
    const approvalDoc = asTable(doc.approval);
    const curMode = approvalDoc.mode === "auto" ? "auto" : "ask";
    const mode = await q(
      async () => io.prompts.select({
        message: "Who decides when the agent wants to do something risky?",
        options: [
          { value: "ask", label: "I do (rho asks me)", hint: "the safe default" },
          { value: "auto", label: "The approval role decides, and asks me when unsure" },
        ],
        initial: curMode,
      }),
      curMode,
    );
    if (mode === "ask" || mode === "auto") {
      answers.approval = { mode };
      // Asked, so an empty answer clears the policy.
      if (interactive && mode === "auto") {
        answers.approval.policy = need(await io.prompts.text({
          message: "Extra guidance for the approval role (empty for none)",
          initial: asString(approvalDoc.policy) ?? "",
        }));
      }
    }

    // 5. MCP servers.
    const servers: Table = { ...asTable(mcpDoc.mcpServers) };
    const trustedOrig = asStrings(approvalDoc.trusted_mcp);
    const trusted = new Set(trustedOrig);
    let mcpChanged = false;
    if (interactive) mcpChanged = await mcpStep(servers, trusted);
    if (answers.approval && (trusted.size !== trustedOrig.length || trustedOrig.some((n) => !trusted.has(n)))) {
      answers.approval.trustedMcp = [...trusted];
    }

    // 6. Write.
    if (Object.keys(changedRoles).length || !curDefault) {
      // A fresh config also gets the roles the wizard's defaults name; roles already there are left to the owner.
      const base = defaultRoles(changedRoles.default ?? curDefault!, changedRoles.smol ?? curSmol ?? changedRoles.default ?? curDefault!);
      const fresh = Object.fromEntries(Object.entries(base).filter(([n]) => docRoles[n] === undefined && changedRoles[n] === undefined));
      answers.roles = { ...fresh, ...changedRoles };
    }
    const config = renderConfig(existing, answers);
    const envText = renderEnv(readConfigText(envFile), secrets);
    const valid = validateConfig(config, { ...env, ...secrets }, configFile);
    const mcp = mcpChanged
      ? { file: mcpPath(valid.paths.dataDir), text: `${JSON.stringify({ ...mcpDoc, mcpServers: servers }, null, 2)}\n` }
      : undefined;
    return { config, env: envText, configFile, envFile, ...(mcp ? { mcp } : {}), ...(tokenMissing ? { tokenMissing } : {}) };
  } catch (e) {
    if (e instanceof Cancelled) return undefined;
    throw e;
  }

  /** Step 1: provider (and its endpoint and login), then the default and smol models, then optionally the other roles. */
  async function providerStep(runtime: ModelRuntime): Promise<void> {
    const providers = providerChoices(runtime);
    const known = new Set(providers.map((p) => p.id));
    const docProviders = asTable(doc.providers);
    const custom = Object.keys(docProviders).filter((id) => !known.has(id));
    const curRef = safeRef(curDefault);
    const curProvider = curRef && (known.has(curRef.provider) || custom.includes(curRef.provider)) ? curRef.provider : undefined;

    const chosen = need(await io.prompts.select({
      message: "Which provider should rho use?",
      options: [
        ...providers.map((p) => ({ value: p.id, label: `${p.name}${p.configured ? " (configured)" : ""}`, hint: p.auth === "oauth" ? "browser sign-in" : "API key" })),
        ...custom.map((id) => ({ value: id, label: `${id} (custom endpoint)` })),
        { value: CUSTOM, label: "Another provider, at its own endpoint" },
      ],
      ...(curProvider ? { initial: curProvider } : {}),
    }));
    let id = chosen;
    if (chosen === CUSTOM) {
      id = need(await io.prompts.text({
        message: "An id for this provider (used in model names, like local/qwen3)",
        validate: (v) => (/^[A-Za-z0-9_-]+$/.test(v) ? undefined : "letters, digits, - and _ only"),
      }));
    }
    const isKnown = known.has(id);
    const choice = providers.find((p) => p.id === id);
    const name = choice?.name ?? id;

    // A custom endpoint: base URL, the api for an id pi does not know, and where its key lives.
    const existingEndpoint = asTable(docProviders[id]);
    const endpoint = !isKnown
      || need(await io.prompts.confirm({ message: `Use a custom endpoint for ${name}?`, initial: asString(existingEndpoint.base_url) !== undefined }));
    if (endpoint) {
      const baseUrl = need(await io.prompts.text({
        message: `Base URL for ${name}`,
        initial: asString(existingEndpoint.base_url) ?? "",
        validate: (v) => (/^https?:\/\/\S+$/.test(v) ? undefined : "a URL starting with http:// or https://"),
      }));
      const api = isKnown ? undefined : need(await io.prompts.text({
        message: "Which API does it speak (pi's api name)",
        initial: asString(existingEndpoint.api) ?? "openai-completions",
        validate: (v) => (v.trim() ? undefined : "an api name is required, for example openai-completions"),
      }));
      const keyEnv = need(await io.prompts.text({
        message: "Environment variable holding its API key (empty for none)",
        initial: asString(existingEndpoint.api_key_env) ?? "",
        validate: (v) => (v ? validateEnvName(v) : undefined),
      }));
      answers.provider = { id, baseUrl, ...(api ? { api } : {}), ...(keyEnv ? { apiKeyEnv: keyEnv } : {}) };
      if (keyEnv && !env[keyEnv]) {
        const key = need(await io.prompts.secret({ message: `Paste the API key for ${keyEnv} (Enter to set it later)` }));
        if (key) secrets[keyEnv] = key;
      }
    } else if (choice && !choice.configured) {
      await credentials(runtime, choice.id, name);
    }

    // The models.
    const list = isKnown ? modelChoices(runtime, id) : [];
    const typeModel = async (message: string, initial: string | undefined): Promise<string> => {
      const modelId = need(await io.prompts.text({ message, ...(initial ? { initial } : {}), validate: (v) => (v.trim() && !/\s/.test(v) ? undefined : "a model id, as the endpoint names it") }));
      const ref = `${id}/${modelId}`;
      (answers.models ??= []).push(ref);
      return ref;
    };
    const sameProvider = curRef?.provider === id;
    const model = list.length
      ? await pickRole(runtime, "Which model should be the default?", list, sameProvider ? curDefault : undefined)
      : await typeModel(`Model id on ${name}, as it names it`, sameProvider ? curRef?.model : undefined);
    if (model !== curDefault) changedRoles.default = model;
    const smol = list.length
      ? await pickRole(runtime, "Which model for the small jobs (titles, compaction)?", list, curSmol, model)
      : need(await io.prompts.text({ message: "Model for the small jobs (titles, compaction)", initial: curSmol ?? model, validate: (v) => (v.startsWith("@") || safeRef(v) ? undefined : "provider/model, or @default") }));
    if (smol !== curSmol) changedRoles.smol = smol;

    // Optionally the other roles.
    if (need(await io.prompts.confirm({ message: "Set the other roles (vision, compact, title, approval, ...) too?", initial: false }))) {
      const fresh = defaultRoles(model, smol);
      for (const role of KNOWN_ROLES) {
        if (role === "default" || role === "smol") continue;
        const current = roleModel(docRoles[role]) ?? fresh[role];
        let pick = await pickRole(runtime, `Model for the ${role} role`, list, current, model, true);
        if (pick === TYPE_REF) {
          pick = need(await io.prompts.text({ message: `Model for the ${role} role (provider/model, or @default, @smol)`, validate: (v) => (v.startsWith("@") || safeRef(v) ? undefined : "provider/model, or an alias like @default") }));
        }
        if (pick !== roleModel(docRoles[role])) changedRoles[role] = pick;
      }
    }
  }

  /** Credentials for a provider that has none: pi's login, then a failure menu; a provider with no login takes an API key. */
  async function credentials(runtime: ModelRuntime, id: string, name: string): Promise<void> {
    let again = true;
    while (again) {
      again = false;
      const result = await loginProvider({ runtime, provider: id, prompts: io.prompts });
      if (result === "ok") return;
      if (result === "no-login") return apiKey(id, name);
      const next = need(await io.prompts.select({
        message: `${name} is not signed in. What now?`,
        options: [
          { value: "retry", label: "Try again" },
          { value: "key", label: "Use an API key instead" },
          { value: "skip", label: "Skip" },
        ],
        initial: "retry",
      }));
      if (next === "retry") again = true;
      else if (next === "key") return apiKey(id, name);
      else io.prompts.note(`${name} has no credentials yet: rho serve will not start until its API key is in .env (or the environment).`);
    }
  }

  async function apiKey(id: string, name: string): Promise<void> {
    const varName = need(await io.prompts.text({
      message: "Environment variable to store the key in",
      initial: `${id.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
      validate: validateEnvName,
    }));
    const key = need(await io.prompts.secret({
      message: `Paste ${name}'s API key (it goes into .env)`,
      validate: (v) => (v.trim() ? undefined : "the key is empty"),
    }));
    secrets[varName] = key;
    answers.provider = { ...answers.provider, id, apiKeyEnv: varName };
  }

  /**
   * A model, typed to filter. The current value is always offered (and chosen by Enter); a model that reasons then
   * asks its thinking level in a short select of its own. With `others`, the aliases and "type a ref" are offered too.
   */
  async function pickRole(runtime: ModelRuntime, message: string, list: string[], current: string | undefined, fallbackInitial?: string, others = false): Promise<string> {
    const curRef = safeRef(current);
    const curBase = curRef ? `${curRef.provider}/${curRef.model}` : undefined;
    const options = list.map((m) => ({ value: m, label: m }));
    let initial: string | undefined = curBase && list.includes(curBase) ? curBase : undefined;
    if (current && !initial) {
      options.unshift({ value: current, label: `${current} (current)` });
      initial = current;
    }
    if (others) {
      options.unshift(...["@default", "@smol"].filter((a) => a !== current).map((a) => ({ value: a, label: `${a} (the same model)` })));
      options.push({ value: TYPE_REF, label: "Type a model ref..." });
    }
    const fb = safeRef(fallbackInitial);
    const fbBase = fb ? `${fb.provider}/${fb.model}` : undefined;
    initial ??= fbBase && list.includes(fbBase) ? fbBase : undefined;
    const pick = need(await io.prompts.autocomplete({ message, options, ...(initial ? { initial } : {}) }));
    if (pick === current || pick === TYPE_REF || pick.startsWith("@")) return pick;
    const ref = safeRef(pick);
    const levels = ref ? modelLevels(runtime, ref.provider, ref.model) : [];
    if (!levels.length) return pick;
    const level = need(await io.prompts.select({
      message: `Thinking level for ${pick}`,
      options: [{ value: "default", label: "The model's default" }, ...levels.map((l) => ({ value: l, label: l }))],
      initial: curBase === pick && curRef?.level ? curRef.level : "default",
    }));
    return level === "default" ? pick : `${pick}:${level}`;
  }

  /** Step 5: show the servers, then add, remove or mark trusted until done. Returns whether mcp.json changes. */
  async function mcpStep(servers: Table, trusted: Set<string>): Promise<boolean> {
    let changed = false;
    const label = (n: string) => `${n}${trusted.has(n) ? " (trusted)" : ""}`;
    for (;;) {
      const names = Object.keys(servers);
      io.prompts.info(names.length ? `MCP servers: ${names.map(label).join(", ")}` : "No MCP servers yet.");
      const action = need(await io.prompts.select({
        message: "MCP servers",
        options: [
          { value: "done", label: "Done" },
          { value: "add", label: "Add a server" },
          ...(names.length ? [{ value: "remove", label: "Remove a server" }, { value: "trust", label: "Mark a server trusted, or not" }] : []),
        ],
        initial: "done",
      }));
      if (action === "done") return changed;
      if (action === "add") {
        const line = need(await io.prompts.text({
          message: "Add a server as `name: command args` (quote an argument that has spaces; empty to go back)",
          placeholder: "docs: npx -y @modelcontextprotocol/server-filesystem .",
        }));
        if (!line.trim()) continue;
        const parsed = parseMcpServer(line);
        if (!parsed) {
          io.prompts.note("That is not `name: command args`; try again.");
          continue;
        }
        const old = servers[parsed.name];
        if (old !== undefined && !need(await io.prompts.confirm({ message: `${parsed.name} already exists. Replace its command and arguments? (its other settings stay)`, initial: false }))) continue;
        const entry: Table = { ...asTable(old), command: parsed.command };
        if (parsed.args.length) entry.args = parsed.args;
        else delete entry.args;
        servers[parsed.name] = entry;
        const trust = need(await io.prompts.confirm({ message: `Trust ${parsed.name}? Its calls then skip approval.`, initial: trusted.has(parsed.name) }));
        if (trust) trusted.add(parsed.name);
        else trusted.delete(parsed.name);
        changed = true;
      } else {
        const name = need(await io.prompts.select({
          message: action === "remove" ? "Remove which server?" : "Mark which server?",
          options: [...names.map((n) => ({ value: n, label: label(n) })), { value: "", label: "Back" }],
          initial: "",
        }));
        if (!name) continue;
        if (action === "remove") {
          if (!need(await io.prompts.confirm({ message: `Remove ${name} from mcp.json?`, initial: false }))) continue;
          delete servers[name];
          trusted.delete(name);
          changed = true;
        } else if (trusted.has(name)) trusted.delete(name);
        else trusted.add(name);
      }
    }
  }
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
  let written: string[];
  try {
    written = writeSetup({
      configFile: collected.configFile, envFile: collected.envFile, config: collected.config, env: collected.env,
      ...(collected.mcp ? { mcp: collected.mcp } : {}),
    });
  } catch (e) {
    if (e instanceof Error && !(e instanceof ConfigError)) {
      io.stderr(`rho: could not write the setup files: ${e.message}`);
      return 1;
    }
    throw e;
  }
  io.prompts.info(`Wrote ${written.join(", ")}.`);
  io.prompts.info(collected.tokenMissing
    ? `Set ${collected.tokenMissing} in ${collected.envFile} (or the environment), then start rho with: rho serve`
    : "Start rho with: rho serve");
  return 0;
}
