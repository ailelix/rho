import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Model } from "@earendil-works/pi-ai";
import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ConfigError, type RhoConfig } from "../config/load.ts";
import { readDiscovered } from "./discovered.ts";
import type { ModelRef } from "./ref.ts";

type Json = Record<string, unknown>;
type ProviderOut = Json & { models?: Json[]; modelOverrides?: Record<string, Json> };

/** Provider ids pi knows by itself (built-in catalog): a runtime that loads no models.json. */
export async function knownProviderIds(agentDir: string): Promise<Set<string>> {
  const rt = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null });
  return new Set(rt.getProviders().map((p) => p.id));
}

export async function writeModelsJson(agentDir: string, providers: RhoConfig["providers"], models: RhoConfig["models"]): Promise<void> {
  const known = await knownProviderIds(agentDir);
  const out: Record<string, ProviderOut> = {};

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
    const mo: Json = {};
    if (ov.contextWindow !== undefined) mo.contextWindow = ov.contextWindow;
    const p = (out[provider] ??= {});
    if (known.has(provider)) {
      // pi applies modelOverrides only to models it already has.
      if (ov.vision !== undefined) mo.input = ov.vision ? ["text", "image"] : ["text"];
      (p.modelOverrides ??= {})[model] = mo;
    } else {
      // A provider pi does not know has no models of its own: [models] entries are its whole model list.
      (p.models ??= []).push({ id: model, ...mo, input: ov.vision ? ["text", "image"] : ["text"] });
    }
  }

  // A custom provider's fetched models follow its [models] entries; an entry keeps its own settings.
  const discovered = readDiscovered(agentDir);
  for (const id of Object.keys(providers)) {
    if (known.has(id)) continue;
    const list = discovered[id]?.models ?? [];
    if (!list.length) continue;
    const p = out[id]!;
    const have = new Set((p.models ?? []).map((m) => m.id));
    for (const m of list) {
      if (have.has(m.id)) continue;
      have.add(m.id);
      (p.models ??= []).push({
        id: m.id,
        ...(m.name ? { name: m.name } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        input: m.vision ? ["text", "image"] : ["text"],
      });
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
