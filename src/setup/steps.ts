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

/** Splits on whitespace, keeping a quoted run ("two words" or 'two words') together and dropping its quotes. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

export type ParsedMcpServer =
  | { name: string; command: string; args: string[] }
  | { name: string; url: string };

/** `name: command args` or `name: http(s)://…` → a server entry; undefined when there is no valid name, no colon, no command, or a bad URL. */
export function parseMcpServer(text: string): ParsedMcpServer | undefined {
  const m = /^\s*([A-Za-z0-9_-]{1,64})\s*:(?!\/\/)\s*(\S.*)$/.exec(text);
  if (!m) return undefined;
  const name = m[1]!;
  const rhs = m[2]!.trim();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(rhs)) {
    if (/\s/.test(rhs) || validateHttpUrl(rhs)) return undefined;
    return { name, url: rhs };
  }
  const [command, ...args] = splitArgs(rhs);
  if (!command) return undefined;
  return { name, command, args };
}

/** Env variable names from `A, B C`: split on commas and whitespace, deduped, order kept. */
export function parseEnvVars(text: string): string[] {
  return [...new Set(text.split(/[\s,]+/).filter((s) => s !== ""))];
}

/** Env var names are letters, digits and underscores, not starting with a digit; empty is none. */
export function validateEnvVars(v: string): string | undefined {
  for (const name of parseEnvVars(v)) {
    const err = validateEnvName(name);
    if (err) return `"${name}": ${err}`;
  }
  return undefined;
}

/** A problem message for a time zone the runtime does not know, else undefined. */
export function validateTimezone(v: string): string | undefined {
  try {
    new Intl.DateTimeFormat("en", { timeZone: v });
    return v.trim() ? undefined : "a time zone name is required";
  } catch {
    return `"${v}" is not a valid IANA time zone (for example Europe/London)`;
  }
}

/** The loader's rule for a variable name. */
export function validateEnvName(v: string): string | undefined {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(v) ? undefined : "a variable name is letters, digits and underscores, not starting with a digit";
}

/** An http:// or https:// URL for endpoints and SearXNG base_url. */
export function validateHttpUrl(v: string): string | undefined {
  try {
    const u = new URL(v.trim());
    if (u.protocol === "http:" || u.protocol === "https:") return undefined;
  } catch {
    // fall through
  }
  return "a URL starting with http:// or https://";
}

/** Channel IDs are digit strings, separated by commas or spaces; empty is none. */
export function validateChannels(v: string): string | undefined {
  return parseChannels(v).every((c) => /^\d+$/.test(c)) ? undefined : "channel IDs are digits only";
}

/** The system's IANA zone, falling back to UTC where the runtime cannot say. */
export function systemTimezone(env: Record<string, string | undefined> = process.env): string {
  return env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}
