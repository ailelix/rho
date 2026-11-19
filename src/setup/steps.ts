/**
 * The setup wizard's rules, with no prompts: what an answer means, what the choices are, what a good default is.
 * Kept out of the interview so all of it is testable without a terminal.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "../models/ref.ts";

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

/** Every model of a provider, as `provider/model`, then the same with each thinking level that model supports. */
export function modelChoices(runtime: ModelRuntime, provider: string): string[] {
  const models = runtime.getModels(provider);
  if (!models.length) return [];
  const out: string[] = [];
  for (const m of models) {
    out.push(`${provider}/${m.id}`);
    // A level is offered when the model reasons and the catalog does not mark it unsupported (null).
    if (!m.reasoning) continue;
    for (const level of THINKING_LEVELS) {
      if (m.thinkingLevelMap?.[level] !== null) out.push(`${provider}/${m.id}:${level}`);
    }
  }
  return out;
}

/** The role set a fresh config starts from: one model everywhere, except the roles that want something cheaper. */
export function defaultRoles(model: string, smol = model): Record<string, string> {
  return {
    default: model,
    smol,
    vision: "@default",
    compact: "@smol",
    title: "@smol",
    approval: "@smol",
  };
}

/** A Discord snowflake: 17 to 20 digits. A leading mention or a trailing space is not one. */
export function parseOwnerId(text: string): string | undefined {
  return /^\d{17,20}$/.test(text) ? text : undefined;
}

/** Channel IDs from `1, 2 3`: split on commas and whitespace, deduped, order kept. */
export function parseChannels(text: string): string[] {
  const ids = text.split(/[\s,]+/).filter((s) => s !== "");
  return [...new Set(ids)];
}

/** `name: command args` → a server entry; undefined when there is no name, no colon or no command. */
export function parseMcpServer(text: string): { name: string; command: string; args: string[] } | undefined {
  const m = /^\s*([A-Za-z0-9_.-]+)\s*:\s*(\S.*)$/.exec(text);
  if (!m) return undefined;
  const [command, ...args] = m[2]!.trim().split(/\s+/);
  if (!command) return undefined;
  return { name: m[1]!, command, args };
}

/** The system's IANA zone, falling back to UTC where the runtime cannot say. */
export function systemTimezone(env: Record<string, string | undefined> = process.env): string {
  return env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
