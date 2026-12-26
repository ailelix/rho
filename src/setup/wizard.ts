/**
 * The setup interview: four skippable sections (`provider`, `platform`, `search`, `mcp`) in order, every default
 * taken from the current config, and one atomic write at the end. Esc skips the current section (dropping its partial
 * answers and keeping its existing config untouched); Ctrl+C quits and writes nothing. The wizard keeps every setting
 * it does not ask about (including timezone, approval mode/policy and progress mode) and drops comments (it rewrites
 * the file).
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigError, loadDotenv, parseConfig, SEARCH_KEY_ENV, SEARCH_PROVIDERS, type RhoConfig, type SearchProvider } from "../config/load.ts";
import { parseModelRef, type ModelRef } from "../models/ref.ts";
import { modelChoices, modelLevels, providerChoices } from "../models/choices.ts";
import { loginProvider, type Prompts } from "../models/login.ts";
import { KNOWN_ROLES, resolveRoles, validateConfig } from "../models/roles.ts";
import {
  defaultRoles, parseEnvVars, parseMcpServer,
  validateEnvName, validateEnvVars, validateHttpUrl,
} from "./steps.ts";
import { SETUP_PLATFORMS } from "./platforms/index.ts";
import {
  defaultConfigPath, readConfigText, renderConfig, renderEnv, writeConfig, type SetupAnswers,
} from "../config/write.ts";

export const SETUP_SECTIONS = ["provider", "platform", "search", "mcp"] as const;
export type SetupSection = (typeof SETUP_SECTIONS)[number];
export const isSetupSection = (s: string): s is SetupSection => (SETUP_SECTIONS as readonly string[]).includes(s);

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
  /** True when nothing was applied (every active section was skipped with Esc); setup writes nothing and exits 0. */
  unchanged?: boolean;
}

type Table = Record<string, unknown>;

/** Ctrl+C anywhere in the interview: quits without writing. */
class Cancelled extends Error {}
/** Esc anywhere inside a section: drops only that section's partial answers and moves on. */
class SkipSection extends Error {}

const asTable = (v: unknown): Table => (v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Table) : {});
const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** An error in a value the wizard itself asks about: the owner repairs it by answering, so it does not refuse the run. */
const REPAIRABLE = /roles\.default (is required|must name a model)|\[discord\] has moved to \[platforms\.discord\]|platforms\.\w+\.|search\.(provider|api_key_env|base_url)/;

/** The document without the values the wizard asks about, with a stand-in default role: what is left must load. */
function withoutAsked(doc: Table): Table {
  const d: Table = { ...doc };
  delete d.roles;
  delete d.discord;
  delete d.platforms;
  delete d.search;
  d.roles = { default: "x/y" };
  return d;
}

/**
 * The current config. `doc` is the raw TOML, which every default is read from. `cfg` is the config minus what the
 * wizard asks about (paths, providers, models, timezone, approval mode/policy, the rest): it has to load, so a file
 * that is broken somewhere the wizard does not ask about is refused before any question. A value the wizard asks about
 * (roles, Discord, search) may be missing or wrong: the owner repairs it by answering.
 */
export function currentConfig(text: string | undefined, env: Record<string, string | undefined>, configFile: string): { doc: Table; cfg: RhoConfig } {
  let doc: Table = {};
  if (text?.trim()) {
    try {
      doc = parseToml(text) as Table;
    } catch (e) {
      throw new ConfigError(`${configFile} is not valid TOML: ${(e as Error).message}. Fix it, or move it aside, before running rho setup.`);
    }
    try {
      resolveRoles(parseConfig(text, env, configFile).roles);
    } catch (e) {
      if (!(e instanceof ConfigError) || !REPAIRABLE.test(e.message)) throw e;
    }
  }
  return { doc, cfg: parseConfig(stringifyToml(withoutAsked(doc)), { ...env }, configFile) };
}

/** The path of pi's `agent/mcp.json` under a data dir. */
export const mcpPath = (dataDir: string): string => join(dataDir, "agent", "mcp.json");

function parseMcpFile(text: string | undefined, file: string): Table {
  const clean = text?.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!clean?.trim()) return {};
  try {
    return asTable(JSON.parse(clean));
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
 * The interview. Returns the files it would write, or undefined when the owner quits with Ctrl+C.
 * With `interactive: false` every question takes its default and nothing is prompted (the `--yes` path).
 */
export async function collect(io: SetupIo, o: { interactive?: boolean; section?: SetupSection } = {}): Promise<Collected | undefined> {
  const interactive = o.interactive ?? true;
  const sections: readonly SetupSection[] = o.section ? [o.section] : SETUP_SECTIONS;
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

  const abortForCancel = (): never => {
    if (io.prompts.cancelReason?.() === "skip") throw new SkipSection();
    throw new Cancelled();
  };

  /**
   * Asks when interactive and returns the answer; a cancelled prompt (`undefined`) skips the section on Esc
   * or cancels the interview on Ctrl+C. Non-interactive runs take the fallback unasked.
   */
  const q = async (ask: () => Promise<string | undefined>, fallback?: string): Promise<string | undefined> => {
    if (!interactive) return fallback;
    const answer = await ask();
    if (answer === undefined) abortForCancel();
    return answer;
  };
  /** A prompt's answer; cancelling skips the section on Esc or cancels setup on Ctrl+C. */
  const need = <T>(v: T | undefined): T => {
    if (v === undefined) abortForCancel();
    return v as T;
  };

  const docRoles = asTable(doc.roles);
  // A default that references a role is not a model: it is asked for again, like a missing one.
  const rawDefault = roleModel(docRoles.default);
  const curDefault = rawDefault?.startsWith("@") ? undefined : rawDefault;
  const curSmol = roleModel(docRoles.smol);
  const changedRoles: Record<string, string> = {};
  const docPlatforms: Table = { ...asTable(doc.platforms) };
  let migratedLegacyDiscord = false;
  if (doc.discord !== undefined) {
    migratedLegacyDiscord = true;
    answers.removeLegacyDiscord = true;
    if (docPlatforms.discord === undefined) {
      docPlatforms.discord = { ...asTable(doc.discord) };
      answers.platforms = { ...(answers.platforms ?? {}), discord: { ...asTable(doc.discord) } };
    }
    io.prompts.info("Moved [discord] to [platforms.discord].");
  }
  const docSearch = asTable(doc.search);
  let servers: Table = { ...asTable(mcpDoc.mcpServers) };
  let mcpChanged = false;
  let providerSkipped = false;
  let applied = 0;

  try {
    if (!interactive && !curDefault) {
      throw new ConfigError("nothing to write yet: there is no default model. Run `rho setup` without --yes to pick one");
    }
    for (const sec of sections) {
      if (sec === "provider") {
        if (interactive && io.runtime) {
          if (!o.section) io.prompts.info("1/4 Provider, model and roles (Esc to skip)");
          else io.prompts.info("Provider, model and roles (Esc to skip)");
          try {
            const res = await providerStep(io.runtime);
            if (res.provider) answers.provider = res.provider;
            if (res.models.length) answers.models = res.models;
            Object.assign(changedRoles, res.roles);
            if (res.defaultFallback !== undefined) answers.defaultFallback = res.defaultFallback;
            Object.assign(secrets, res.secrets);
            applied++;
          } catch (e) {
            if (!(e instanceof SkipSection)) throw e;
            providerSkipped = true;
            io.prompts.info("Skipped provider, model and roles.");
          }
        } else if (!interactive) {
          applied++;
        }
      } else if (sec === "platform") {
        if (interactive) {
          io.prompts.info(o.section ? "Platforms (Esc to skip)" : "2/4 Platforms (Esc to skip)");
          try {
            const configured = SETUP_PLATFORMS
              .filter((m) => docPlatforms[m.name] !== undefined)
              .map((m) => m.name);
            const selected = need(await (io.prompts.multiselect
              ? io.prompts.multiselect({
                  message: "Which messaging platforms do you want to configure?",
                  options: SETUP_PLATFORMS.map((m) => ({
                    value: m.name,
                    label: m.label,
                    ...(m.hint ? { hint: m.hint } : {}),
                  })),
                  initial: configured,
                  required: false,
                })
              : Promise.resolve(configured.length ? configured : SETUP_PLATFORMS.map((m) => m.name))));

            const selectedSet = new Set(selected);
            const platformChanges: Record<string, Record<string, unknown> | null> = { ...(answers.platforms ?? {}) };
            let anyPlatformApplied = false;

            for (const name of configured) {
              if (!selectedSet.has(name)) {
                const remove = need(await io.prompts.confirm({
                  message: `Remove [platforms.${name}] from the config?`,
                  initial: false,
                }));
                if (remove) {
                  platformChanges[name] = null;
                  anyPlatformApplied = true;
                }
              }
            }

            const ctx = {
              env,
              prompts: io.prompts,
              interactive,
              dataDir: cfg.paths.dataDir,
              need,
              q,
            };
            for (const mod of SETUP_PLATFORMS) {
              if (!selectedSet.has(mod.name)) continue;
              try {
                io.prompts.info(`Platform — ${mod.label} (Esc to skip)`);
                const res = await mod.ask(asTable(docPlatforms[mod.name]), ctx);
                if (res.config) {
                  platformChanges[mod.name] = res.config;
                  anyPlatformApplied = true;
                }
                Object.assign(secrets, res.secrets);
              } catch (e) {
                if (!(e instanceof SkipSection)) throw e;
                io.prompts.info(`Skipped ${mod.label}.`);
              }
            }

            if (Object.keys(platformChanges).length > 0) answers.platforms = platformChanges;
            if (anyPlatformApplied || configured.length > 0 || selected.length === 0) applied++;
          } catch (e) {
            if (!(e instanceof SkipSection)) throw e;
            io.prompts.info("Skipped platforms.");
          }
        } else {
          // Non-interactive (`--yes`): keep configured/migrated platform tables as-is.
          applied++;
        }
      } else if (sec === "search") {
        if (interactive) {
          io.prompts.info(o.section ? "Web search (Esc to skip)" : "3/4 Web search (Esc to skip)");
        }
        try {
          const res = await searchStep(docSearch);
          answers.search = res.search;
          Object.assign(secrets, res.secrets);
          applied++;
        } catch (e) {
          if (!(e instanceof SkipSection)) throw e;
          io.prompts.info("Skipped web search.");
        }
      } else if (sec === "mcp") {
        if (interactive) {
          io.prompts.info(o.section ? "Custom MCP servers (Esc to skip)" : "4/4 Custom MCP servers (Esc to skip)");
          const secServers: Table = { ...servers };
          const secSecrets: Record<string, string | undefined> = {};
          try {
            const changed = await mcpStep(secServers, secSecrets);
            if (changed) {
              servers = secServers;
              mcpChanged = true;
            }
            Object.assign(secrets, secSecrets);
            applied++;
          } catch (e) {
            if (!(e instanceof SkipSection)) throw e;
            io.prompts.info("Skipped custom MCP.");
          }
        } else {
          applied++;
        }
      }
    }

    if (interactive && applied === 0 && !migratedLegacyDiscord) {
      return {
        config: existing ?? "",
        env: readConfigText(envFile) ?? "",
        configFile,
        envFile,
        unchanged: true,
      };
    }

    const missingTokens: string[] = [];
    for (const mod of SETUP_PLATFORMS) {
      const updated = answers.platforms?.[mod.name];
      const effective = updated === null ? undefined : (updated ?? (docPlatforms[mod.name] !== undefined ? asTable(docPlatforms[mod.name]) : undefined));
      if (!effective || effective.enabled === false) continue;
      for (const varName of mod.tokenEnvNames(effective)) {
        if (!env[varName] && !secrets[varName] && !missingTokens.includes(varName)) {
          missingTokens.push(varName);
        }
      }
    }
    const tokenMissing = missingTokens.length ? missingTokens.join(", ") : undefined;

    if (Object.keys(changedRoles).length || (!curDefault && !providerSkipped && (!o.section || o.section === "provider"))) {
      if (changedRoles.default ?? curDefault) {
        // A fresh config also gets the roles the wizard's defaults name; roles already there are left to the owner.
        const base = defaultRoles(changedRoles.default ?? curDefault!, changedRoles.smol ?? curSmol ?? changedRoles.default ?? curDefault!);
        const fresh = Object.fromEntries(Object.entries(base).filter(([n]) => docRoles[n] === undefined && changedRoles[n] === undefined));
        answers.roles = { ...fresh, ...changedRoles };
      }
    }
    const config = renderConfig(existing, answers);
    const envText = renderEnv(readConfigText(envFile), secrets);
    const hasDefaultRole = Boolean(changedRoles.default ?? curDefault);
    // Skipping section 1 on a first setup (or running another section first) leaves roles.default unset:
    // validate the rest of the config with a stand-in role, and write config.toml as answered so rho's own
    // `roles.default is required` says what is missing when started.
    const valid = hasDefaultRole
      ? validateConfig(config, { ...env, ...secrets }, configFile)
      : validateConfig(stringifyToml({ ...(parseToml(config) as Table), roles: { ...docRoles, default: "x/y" } }), { ...env, ...secrets }, configFile);
    const mcp = mcpChanged
      ? { file: mcpPath(valid.paths.dataDir), text: `${JSON.stringify({ ...mcpDoc, mcpServers: servers }, null, 2)}\n` }
      : undefined;
    return { config, env: envText, configFile, envFile, ...(mcp ? { mcp } : {}), ...(tokenMissing ? { tokenMissing } : {}) };
  } catch (e) {
    if (e instanceof Cancelled) return undefined;
    throw e;
  }

  /** Section 1: provider (and its endpoint and login), then the default and smol models, optional default fallback, then optionally the other roles. */
  async function providerStep(runtime: ModelRuntime): Promise<{
    provider?: SetupAnswers["provider"];
    models: string[];
    roles: Record<string, string>;
    defaultFallback?: string[];
    secrets: Record<string, string>;
  }> {
    let secProvider: SetupAnswers["provider"];
    const secModels: string[] = [];
    const secRoles: Record<string, string> = {};
    let secDefaultFallback: string[] | undefined;
    const secSecrets: Record<string, string> = {};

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
      secProvider = { id, baseUrl, ...(api ? { api } : {}), ...(keyEnv ? { apiKeyEnv: keyEnv } : {}) };
      if (keyEnv && !env[keyEnv]) {
        const key = need(await io.prompts.secret({ message: `Paste the API key for ${keyEnv} (Enter to set it later)` }));
        if (key) secSecrets[keyEnv] = key;
      }
    } else if (choice && !choice.configured) {
      await credentials(runtime, choice.id, name);
    }

    // The models.
    const list = isKnown ? modelChoices(runtime, id) : [];
    const typeModel = async (message: string, initial: string | undefined): Promise<string> => {
      const modelId = need(await io.prompts.text({ message, ...(initial ? { initial } : {}), validate: (v) => (v.trim() && !/\s/.test(v) ? undefined : "a model id, as the endpoint names it") }));
      const ref = `${id}/${modelId}`;
      secModels.push(ref);
      return ref;
    };
    const sameProvider = curRef?.provider === id;
    const model = list.length
      ? await pickRole(runtime, "Which model should be the default?", list, sameProvider ? curDefault : undefined)
      : await typeModel(`Model id on ${name}, as it names it`, sameProvider ? curRef?.model : undefined);
    if (model !== curDefault) secRoles.default = model;

    // Optional fallback model for `default` from configured providers (including this provider).
    const docFallbacks = asStrings(asTable(docRoles.default).fallback);
    const curFallbacks = docFallbacks.filter((f) => !f.startsWith("@"));
    const curFallback = curFallbacks[0];
    const configuredProviders = new Set(providers.filter((p) => p.configured || p.id === id).map((p) => p.id));
    for (const pid of custom) configuredProviders.add(pid);
    const fallbackRefs = new Set<string>();
    for (const pid of configuredProviders) {
      for (const m of modelChoices(runtime, pid)) if (m !== model) fallbackRefs.add(m);
    }
    for (const m of [...Object.keys(asTable(doc.models)), ...secModels]) {
      if (m !== model) fallbackRefs.add(m);
    }
    const fbOptions: { value: string; label: string }[] = [
      { value: "", label: "None" },
      ...[...fallbackRefs].map((m) => ({ value: m, label: m })),
    ];
    if (curFallback && curFallback !== model && !fallbackRefs.has(curFallback)) {
      fbOptions.splice(1, 0, { value: curFallback, label: `${curFallback} (current)` });
    }
    fbOptions.push({ value: TYPE_REF, label: "Type a model ref..." });
    let pickedFallback = need(await io.prompts.autocomplete({
      message: "Optional fallback model for the default role (Enter for None)",
      options: fbOptions,
      initial: curFallback && curFallback !== model ? curFallback : "",
    }));
    if (pickedFallback === TYPE_REF) {
      pickedFallback = need(await io.prompts.text({
        message: "Fallback model for the default role (provider/model, empty for none)",
        validate: (v) => (!v.trim() || safeRef(v.trim()) ? undefined : "provider/model (or empty for none)"),
      })).trim();
    }
    if (pickedFallback) {
      if (pickedFallback !== curFallback) secDefaultFallback = [pickedFallback];
      else if (curFallbacks.length < docFallbacks.length) secDefaultFallback = curFallbacks;
    } else if (docFallbacks.length > 0) {
      secDefaultFallback = [];
    }

    const smol = list.length
      ? await pickRole(runtime, "Which model for the small jobs (titles, compaction)?", list, curSmol, model)
      : need(await io.prompts.text({ message: "Model for the small jobs (titles, compaction)", initial: curSmol ?? model, validate: (v) => (v.startsWith("@") || safeRef(v) ? undefined : "provider/model, or @default") }));
    if (smol !== curSmol) secRoles.smol = smol;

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
        if (pick !== roleModel(docRoles[role])) secRoles[role] = pick;
      }
    }

    return {
      ...(secProvider ? { provider: secProvider } : {}),
      models: secModels,
      roles: secRoles,
      ...(secDefaultFallback !== undefined ? { defaultFallback: secDefaultFallback } : {}),
      secrets: secSecrets,
    };

    /** Credentials for a provider that has none: pi's login, then a failure menu; a provider with no login takes an API key. */
    async function credentials(rt: ModelRuntime, provId: string, provName: string): Promise<void> {
      let again = true;
      while (again) {
        again = false;
        const result = await loginProvider({ runtime: rt, provider: provId, prompts: io.prompts });
        if (result === "ok") return;
        if (result === "cancelled") abortForCancel();
        if (result === "no-login") return apiKey(provId, provName);
        const next = need(await io.prompts.select({
          message: `${provName} is not signed in. What now?`,
          options: [
            { value: "retry", label: "Try again" },
            { value: "key", label: "Use an API key instead" },
            { value: "skip", label: "Skip" },
          ],
          initial: "retry",
        }));
        if (next === "retry") again = true;
        else if (next === "key") return apiKey(provId, provName);
        else io.prompts.note(`${provName} has no credentials yet: rho serve will not start until its API key is in .env (or the environment).`);
      }
    }

    async function apiKey(provId: string, provName: string): Promise<void> {
      const varName = need(await io.prompts.text({
        message: "Environment variable to store the key in",
        initial: `${provId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`,
        validate: validateEnvName,
      }));
      const key = need(await io.prompts.secret({
        message: `Paste ${provName}'s API key (it goes into .env)`,
        validate: (v) => (v.trim() ? undefined : "the key is empty"),
      }));
      secSecrets[varName] = key;
      secProvider = { ...secProvider, id: provId, apiKeyEnv: varName };
    }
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

  /** Section 3: pick a web search provider, and ask for its API key or SearXNG base URL when needed. */
  async function searchStep(searchDoc: Table): Promise<{
    search: NonNullable<SetupAnswers["search"]>;
    secrets: Record<string, string>;
  }> {
    const secSecrets: Record<string, string> = {};
    const rawProvider = asString(searchDoc.provider);
    const curProvider: SearchProvider =
      rawProvider && (SEARCH_PROVIDERS as readonly string[]).includes(rawProvider)
        ? (rawProvider as SearchProvider)
        : "duckduckgo";
    const provider = (interactive
      ? need(await io.prompts.select({
        message: "Web search provider",
        options: [
          { value: "brave", label: "Brave Search", hint: "API key in .env" },
          { value: "searxng", label: "SearXNG", hint: "self-hosted base URL" },
          { value: "tavily", label: "Tavily", hint: "API key in .env" },
          { value: "exa", label: "Exa", hint: "API key in .env" },
          { value: "duckduckgo", label: "DuckDuckGo", hint: "no API key required" },
          { value: "off", label: "Off", hint: "disable web_search" },
        ],
        initial: curProvider,
      }))
      : curProvider) as SearchProvider;

    const defaultKeyEnv = SEARCH_KEY_ENV[provider];
    if (defaultKeyEnv) {
      const storedKeyEnv = asString(searchDoc.api_key_env);
      const curKeyEnv =
        rawProvider === provider && storedKeyEnv && !validateEnvName(storedKeyEnv) ? storedKeyEnv : defaultKeyEnv;
      const label = provider[0]!.toUpperCase() + provider.slice(1);
      const keyEnv = await q(
        async () => io.prompts.text({
          message: `Environment variable holding the ${label} API key`,
          initial: curKeyEnv,
          validate: validateEnvName,
        }),
        curKeyEnv,
      );
      if (keyEnv && interactive && !env[keyEnv]) {
        const key = need(await io.prompts.secret({
          message: `Paste the API key for ${keyEnv} (Enter to set it later)`,
        }));
        if (key) secSecrets[keyEnv] = key;
      }
      return { search: { provider, ...(keyEnv ? { apiKeyEnv: keyEnv } : {}) }, secrets: secSecrets };
    }

    if (provider === "searxng") {
      const curUrl = asString(searchDoc.base_url) ?? "";
      if (!interactive && !curUrl) {
        throw new ConfigError('search.base_url is required when search.provider is "searxng"');
      }
      const baseUrl = await q(
        async () => io.prompts.text({
          message: "SearXNG base URL",
          ...(curUrl ? { initial: curUrl } : {}),
          placeholder: "http://localhost:8080",
          validate: validateHttpUrl,
        }),
        curUrl,
      );
      return { search: { provider, ...(baseUrl ? { baseUrl: baseUrl.trim() } : {}) }, secrets: secSecrets };
    }

    return { search: { provider }, secrets: secSecrets };
  }

  /** Section 4: show the servers, then add or remove until done. Returns whether mcp.json changes. */
  async function mcpStep(secServers: Table, secSecrets: Record<string, string | undefined>): Promise<boolean> {
    let changed = false;
    for (;;) {
      const names = Object.keys(secServers);
      io.prompts.info(names.length ? `MCP servers: ${names.join(", ")}` : "No MCP servers yet.");
      const action = need(await io.prompts.select({
        message: "MCP servers",
        options: [
          { value: "done", label: "Done" },
          { value: "add", label: "Add a server" },
          ...(names.length ? [{ value: "remove", label: "Remove a server" }] : []),
        ],
        initial: "done",
      }));
      if (action === "done") return changed;
      if (action === "add") {
        const line = need(await io.prompts.text({
          message: "Add a server as `name: command args` or `name: https://...` (quote an argument that has spaces; empty to go back)",
          placeholder: "docs: npx -y @modelcontextprotocol/server-filesystem .",
        }));
        if (!line.trim()) continue;
        const parsed = parseMcpServer(line);
        if (!parsed) {
          io.prompts.note("That is not `name: command args` or `name: https://...`; try again.");
          continue;
        }
        const nsClash = Object.keys(secServers).find((k) => k !== parsed.name && mcpNamespace(k) === mcpNamespace(parsed.name));
        if (nsClash !== undefined) {
          io.prompts.note(`"${parsed.name}" conflicts with configured server "${nsClash}"; choose another name.`);
          continue;
        }
        const old = secServers[parsed.name];
        if (old !== undefined && !need(await io.prompts.confirm({ message: `${parsed.name} already exists. Replace its connection? (its other settings stay)`, initial: false }))) continue;
        const oldTable = asTable(old);
        const entry: Table = { ...oldTable };
        if ("url" in parsed) {
          entry.url = parsed.url;
          delete entry.command;
          delete entry.args;
          delete entry.type;
          delete entry.cwd;
        } else {
          entry.command = parsed.command;
          delete entry.url;
          delete entry.type;
          delete entry.headers;
          delete entry.oauth;
          delete entry.auth;
          if (parsed.args.length) entry.args = parsed.args;
          else delete entry.args;
        }
        const oldEnv = asTable(oldTable.env);
        const curVars = Object.keys(oldEnv).join(", ");
        const envInput = need(await io.prompts.text({
          message: `Environment variables ${parsed.name} needs (comma or space separated; empty for none)`,
          initial: curVars,
          validate: validateEnvVars,
        }));
        const envVars = parseEnvVars(envInput);
        if (envVars.length) {
          const nextEnv: Record<string, string> = {};
          for (const name of envVars) {
            const existingVal = typeof oldEnv[name] === "string" ? oldEnv[name] : undefined;
            nextEnv[name] = existingVal ?? `\${${name}}`;
            if (nextEnv[name] === `\${${name}}` && !env[name] && !secrets[name] && !secSecrets[name]) {
              const val = need(await io.prompts.secret({
                message: `Paste value for ${name} (Enter to set it later)`,
              }));
              if (val) secSecrets[name] = val;
            }
          }
          entry.env = nextEnv;
        } else {
          delete entry.env;
        }
        secServers[parsed.name] = entry;
        changed = true;
      } else {
        const name = need(await io.prompts.select({
          message: "Remove which server?",
          options: [...names.map((n) => ({ value: n, label: n })), { value: "", label: "Back" }],
          initial: "",
        }));
        if (!name) continue;
        if (!need(await io.prompts.confirm({ message: `Remove ${name} from mcp.json?`, initial: false }))) continue;
        delete secServers[name];
        changed = true;
      }
    }
  }
}

/** Runs the interview and writes; the exit code `rho setup` returns. */
export async function setup(io: SetupIo, o: { interactive?: boolean; section?: SetupSection } = {}): Promise<number> {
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
  if (collected.unchanged) {
    io.prompts.info("Nothing was written.");
    return 0;
  }
  let written: string[];
  try {
    written = writeConfig({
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
