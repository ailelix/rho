import { findEnvKeys } from "@earendil-works/pi-ai/compat";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "./ref.ts";

export interface ProviderChoice { id: string; name: string; auth: "api_key" | "oauth"; configured: boolean }

/** pi's providers, alphabetical, with whether each has usable credentials. A keyless local server shows as unconfigured. */
export function providerChoices(runtime: ModelRuntime): ProviderChoice[] {
  return runtime
    .getProviders()
    .map((p) => ({
      id: p.id,
      name: p.name,
      // An OAuth provider gets its credentials from a browser flow; everything else takes a key.
      auth: (p.auth.oauth ? "oauth" : "api_key") as "api_key" | "oauth",
      configured: runtime.getProviderAuthStatus(p.id).configured,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Every model of a provider as `provider/model`, in the catalog's order. Thinking levels are asked separately. */
export function modelChoices(runtime: ModelRuntime, provider: string): string[] {
  return runtime.getModels(provider).map((m) => `${provider}/${m.id}`);
}

/** The thinking levels a model supports: none unless it reasons, and not a level the catalog marks unsupported (null). */
export function modelLevels(runtime: ModelRuntime, provider: string, modelId: string): string[] {
  const m = runtime.getModels(provider).find((x) => x.id === modelId);
  if (!m?.reasoning) return [];
  return THINKING_LEVELS.filter((level) => m.thinkingLevelMap?.[level] !== null);
}

/** An env object in which every variable is set, so `findEnvKeys` lists every variable a provider reads. */
const EVERY_VAR = new Proxy({} as Record<string, string>, {
  get: (_t, k) => (typeof k === "string" ? "set" : undefined),
  has: () => true,
});

/** Every variable pi-ai reads a provider's API key from; undefined when it reads none (ambient credentials, unknown provider). */
export function providerKeyEnvs(providerId: string): string[] | undefined {
  const all = findEnvKeys(providerId, EVERY_VAR);
  return all?.length ? all : undefined;
}

/**
 * The environment variable a provider's API key goes in: one that is already set, else the `…_API_KEY` one, else
 * pi's first. Undefined for providers whose credentials are ambient (AWS, Google ADC) or that pi does not know.
 */
export function providerKeyEnv(providerId: string, env: Record<string, string | undefined>): string | undefined {
  const all = providerKeyEnvs(providerId);
  if (!all?.length) return undefined;
  return all.find((k) => env[k]) ?? all.find((k) => k.endsWith("_API_KEY")) ?? all[0];
}
