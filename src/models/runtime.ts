import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ConfigError, type RhoConfig } from "../config/load.ts";
import { readDiscovered, type DiscoveredModel } from "./discovered.ts";
import type { ModelRef } from "./ref.ts";

type Json = Record<string, unknown>;
type ProviderOut = Json & { models?: Json[]; modelOverrides?: Record<string, Json> };

/** Preferred provider order when resolving a custom provider's model id against pi's built-in catalog. */
const PREFERRED_BUILTIN_PROVIDERS = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "xai",
  "mistral",
  "moonshotai",
  "moonshotai-cn",
  "zai",
  "zai-coding-cn",
  "minimax",
  "minimax-cn",
  "xiaomi",
  "meta",
  "openrouter",
  "vercel-ai-gateway",
  "azure",
  "amazon-bedrock",
  "google-vertex",
  "huggingface",
  "together",
  "fireworks",
  "groq",
  "nvidia",
  "baseten",
  "cerebras",
] as const;

const BUILTIN_PROVIDER_RANK = new Map<string, number>(PREFERRED_BUILTIN_PROVIDERS.map((id, i) => [id, i]));

export interface BuiltinModelIndex {
  byProvider: Map<string, Map<string, Model<any>>>;
  byProviderLower: Map<string, Map<string, Model<any>>>;
  prefExact: Map<string, Model<any>>;
  prefSuffix: Map<string, Model<any>>;
  prefLower: Map<string, Model<any>>;
  prefSuffixLower: Map<string, Model<any>>;
  anyExact: Map<string, Model<any>>;
  anySuffix: Map<string, Model<any>>;
  anyLower: Map<string, Model<any>>;
  anySuffixLower: Map<string, Model<any>>;
}

function setIfBetter(map: Map<string, Model<any>>, key: string, model: Model<any>): void {
  const cur = map.get(key);
  if (!cur || (!(cur.contextWindow > 0) && model.contextWindow > 0)) {
    map.set(key, model);
  }
}

/** Builds a fast lookup index over pi's built-in chat models, ranking first-party and major providers first. */
export function buildBuiltinModelIndex(models: readonly Model<any>[]): BuiltinModelIndex {
  const sorted = [...models].sort((a, b) => {
    const ra = BUILTIN_PROVIDER_RANK.get(a.provider) ?? Number.MAX_SAFE_INTEGER;
    const rb = BUILTIN_PROVIDER_RANK.get(b.provider) ?? Number.MAX_SAFE_INTEGER;
    return ra !== rb ? ra - rb : a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id);
  });

  const index: BuiltinModelIndex = {
    byProvider: new Map(),
    byProviderLower: new Map(),
    prefExact: new Map(),
    prefSuffix: new Map(),
    prefLower: new Map(),
    prefSuffixLower: new Map(),
    anyExact: new Map(),
    anySuffix: new Map(),
    anyLower: new Map(),
    anySuffixLower: new Map(),
  };

  for (const m of sorted) {
    if (!m.id) continue;
    let pm = index.byProvider.get(m.provider);
    if (!pm) {
      pm = new Map();
      index.byProvider.set(m.provider, pm);
    }
    pm.set(m.id, m);

    const lower = m.id.toLowerCase();
    let plm = index.byProviderLower.get(m.provider);
    if (!plm) {
      plm = new Map();
      index.byProviderLower.set(m.provider, plm);
    }
    if (!plm.has(lower)) plm.set(lower, m);

    // Skip tilde routing aliases (e.g. `~anthropic/claude-*-latest`) for cross-provider fallback matching.
    if (m.id.startsWith("~")) continue;

    const preferred = BUILTIN_PROVIDER_RANK.has(m.provider);
    setIfBetter(index.anyExact, m.id, m);
    setIfBetter(index.anyLower, lower, m);
    if (preferred) {
      setIfBetter(index.prefExact, m.id, m);
      setIfBetter(index.prefLower, lower, m);
    }

    const slash = m.id.lastIndexOf("/");
    if (slash > 0 && slash < m.id.length - 1) {
      const tail = m.id.slice(slash + 1);
      const tailLower = tail.toLowerCase();
      setIfBetter(index.anySuffix, tail, m);
      setIfBetter(index.anySuffixLower, tailLower, m);
      if (preferred) {
        setIfBetter(index.prefSuffix, tail, m);
        setIfBetter(index.prefSuffixLower, tailLower, m);
      }
    }
  }

  return index;
}

/**
 * Matches a custom provider's model id against pi's built-in catalog:
 * - For `vendor/model`: exact `vendor` + `model` -> exact `vendor/model` -> bare `model` -> case-insensitive/suffix fallbacks.
 * - For bare `model`: preferred exact -> preferred `vendor/model` suffix -> any exact/suffix -> case-insensitive fallbacks.
 */
export function lookupBuiltinModel(index: BuiltinModelIndex, modelId: string): Model<any> | undefined {
  if (!modelId) return undefined;
  const lower = modelId.toLowerCase();

  const slash = modelId.indexOf("/");
  if (slash > 0 && slash < modelId.length - 1) {
    const prefix = modelId.slice(0, slash);
    const rest = modelId.slice(slash + 1);
    const restLower = rest.toLowerCase();

    const direct = index.byProvider.get(prefix)?.get(rest) ?? index.byProviderLower.get(prefix)?.get(restLower);
    if (direct) return direct;

    return (
      index.prefExact.get(modelId) ??
      index.anyExact.get(modelId) ??
      index.prefExact.get(rest) ??
      index.prefSuffix.get(rest) ??
      index.anyExact.get(rest) ??
      index.anySuffix.get(rest) ??
      index.prefLower.get(lower) ??
      index.anyLower.get(lower) ??
      index.prefLower.get(restLower) ??
      index.prefSuffixLower.get(restLower) ??
      index.anyLower.get(restLower) ??
      index.anySuffixLower.get(restLower)
    );
  }

  return (
    index.prefExact.get(modelId) ??
    index.prefSuffix.get(modelId) ??
    index.anyExact.get(modelId) ??
    index.anySuffix.get(modelId) ??
    index.prefLower.get(lower) ??
    index.prefSuffixLower.get(lower) ??
    index.anyLower.get(lower) ??
    index.anySuffixLower.get(lower)
  );
}

function buildCustomModel(
  id: string,
  ov: RhoConfig["models"][string] | undefined,
  disc: DiscoveredModel | undefined,
  builtin: Model<any> | undefined,
): Json {
  const name = disc?.name ?? (builtin?.name && builtin.name !== id ? builtin.name : undefined);
  const contextWindow = ov?.contextWindow ?? disc?.contextWindow ?? (builtin && builtin.contextWindow > 0 ? builtin.contextWindow : undefined);
  const maxTokens = builtin && builtin.maxTokens > 0 ? builtin.maxTokens : undefined;
  const reasoning = builtin?.reasoning;
  const vision = ov?.vision ?? disc?.vision ?? (builtin ? builtin.input.includes("image") : undefined);
  return {
    id,
    ...(name ? { name } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(builtin?.thinkingLevelMap !== undefined ? { thinkingLevelMap: builtin.thinkingLevelMap } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
    ...(builtin?.cost ? { cost: builtin.cost } : {}),
    ...(builtin?.promptCache !== undefined ? { promptCache: builtin.promptCache } : {}),
    ...(builtin?.inputLimits !== undefined ? { inputLimits: builtin.inputLimits } : {}),
    input: vision ? ["text", "image"] : ["text"],
  };
}

/** Provider ids pi knows by itself (built-in catalog): a runtime that loads no models.json. */
export async function knownProviderIds(agentDir: string): Promise<Set<string>> {
  const rt = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  return new Set(rt.getProviders().map((p) => p.id));
}

export async function writeModelsJson(agentDir: string, providers: RhoConfig["providers"], models: RhoConfig["models"]): Promise<void> {
  const builtinRt = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  const known = new Set(builtinRt.getProviders().map((p) => p.id));
  const out: Record<string, ProviderOut> = {};
  const hasCustom = Object.keys(providers).some((id) => !known.has(id));
  const discovered = hasCustom ? readDiscovered(agentDir) : {};
  const builtinIndex = hasCustom
    ? buildBuiltinModelIndex(builtinRt.getProviders().flatMap((p) => builtinRt.getModels(p.id)))
    : null;
  const discoveredById = new Map<string, Map<string, DiscoveredModel>>();
  for (const id of Object.keys(providers)) {
    if (known.has(id)) continue;
    const list = discovered[id]?.models ?? [];
    if (list.length) discoveredById.set(id, new Map(list.map((m) => [m.id, m])));
  }

  for (const [id, p] of Object.entries(providers)) {
    if (!known.has(id) && !p.api) throw new ConfigError(`providers.${id} is not a pi provider, so it needs an api (e.g. "openai-completions")`);
    if (!known.has(id) && !p.baseUrl) throw new ConfigError(`providers.${id} is not a pi provider, so it needs a base_url`);
    const o: ProviderOut = {};
    if (p.baseUrl !== undefined) o.baseUrl = p.baseUrl;
    if (p.apiKeyEnv !== undefined) o.apiKey = `$${p.apiKeyEnv}`;
    if (p.api !== undefined) o.api = p.api;
    if (p.headers !== undefined) o.headers = p.headers;
    out[id] = o;
  }

  for (const [ref, ov] of Object.entries(models)) {
    const slash = ref.indexOf("/");
    const provider = ref.slice(0, slash);
    const model = ref.slice(slash + 1);
    if (slash <= 0 || !model) throw new ConfigError(`models."${ref}" needs a provider: <provider>/<model>`);
    if (!known.has(provider) && !(provider in providers)) {
      throw new ConfigError(`models."${ref}": provider "${provider}" is neither known to pi nor configured in [providers]`);
    }
    const p = (out[provider] ??= {});
    if (known.has(provider)) {
      // pi applies modelOverrides only to models it already has.
      const mo: Json = {};
      if (ov.contextWindow !== undefined) mo.contextWindow = ov.contextWindow;
      if (ov.vision !== undefined) mo.input = ov.vision ? ["text", "image"] : ["text"];
      (p.modelOverrides ??= {})[model] = mo;
    } else {
      // A provider pi does not know has no models of its own: [models] entries are its whole model list.
      // Precedence: [models] > discovered /models > pi built-in catalog > pi defaults.
      const disc = discoveredById.get(provider)?.get(model);
      const builtin = builtinIndex ? lookupBuiltinModel(builtinIndex, model) : undefined;
      (p.models ??= []).push(buildCustomModel(model, ov, disc, builtin));
    }
  }

  // A custom provider's fetched models follow its [models] entries; an entry keeps its own settings.
  for (const id of Object.keys(providers)) {
    if (known.has(id)) continue;
    const list = discovered[id]?.models ?? [];
    if (!list.length) continue;
    const p = out[id]!;
    const have = new Set((p.models ?? []).map((m) => m.id));
    for (const m of list) {
      if (have.has(m.id)) continue;
      have.add(m.id);
      const builtin = builtinIndex ? lookupBuiltinModel(builtinIndex, m.id) : undefined;
      (p.models ??= []).push(buildCustomModel(m.id, undefined, m, builtin));
    }
  }

  const path = join(agentDir, "models.json");
  let existing: Json = {};
  try {
    existing = JSON.parse(readFileSync(path, "utf8")) as Json;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new ConfigError(`${path} is not valid JSON: ${(e as Error).message}`);
  }
  mkdirSync(agentDir, { recursive: true });
  const tmp = `${path}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify({ ...existing, providers: out }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  chmodSync(tmp, 0o600);
  try {
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export function createModelRuntime(agentDir: string): Promise<ModelRuntime> {
  return ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(agentDir, "models.json") });
}

export function findModel(rt: ModelRuntime, ref: ModelRef): Model<any> {
  const m = rt.getModel(ref.provider, ref.model);
  if (!m) throw new ConfigError(`unknown model ${ref.provider}/${ref.model}`);
  return m;
}

export function supportsImages(model: Model<any>): boolean {
  return model.input.includes("image");
}

const BEDROCK_ENV_VARS = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_BEARER_TOKEN_BEDROCK",
] as const;

/**
 * Every provider key variable pi knows about that is set in `env` (regardless of whether the provider
 * authenticates via env, auth.json, or oauth), plus any env-var label reported by the runtime.
 */
export function providerKeyEnvNames(
  rt: ModelRuntime,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const definedEnv = Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"),
  );
  const names = new Set<string>();
  const providers = rt.getProviders();
  for (const p of providers) {
    for (const k of findEnvKeys(p.id, definedEnv) ?? []) names.add(k);
    const st = rt.getProviderAuthStatus(p.id);
    if (st.label && /^[A-Za-z_][A-Za-z0-9_]*$/.test(st.label) && (st.source === "environment" || Boolean(definedEnv[st.label]))) {
      names.add(st.label);
    }
  }
  if (providers.some((p) => p.id === "amazon-bedrock")) {
    for (const k of BEDROCK_ENV_VARS) {
      if (definedEnv[k]) names.add(k);
    }
  }
  return [...names];
}
