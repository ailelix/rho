import type { RhoConfig } from "./load.ts";

export type LiveHook =
  | "log"
  | "approvalRules"
  | "approvalTimeout"
  | "webProgress"
  | "recall"
  | "reflect"
  | "roles"
  | "models"
  | "providerKey"
  | "webCredentials";

export type LiveHow = "shared" | LiveHook;

export const LIVE_KEYS: Readonly<Record<string, LiveHow>> = {
  // Shared at use time (writing the new value into the gateway's shared cfg object suffices).
  "runs.max_turns": "shared",
  "runs.max_minutes": "shared",
  "runs.progress_every": "shared",
  "runs.progress": "shared",
  "runs.busy_input": "shared",
  "goal.max_rounds": "shared",
  "goal.max_hours": "shared",
  "sessions.idle_dispose_minutes": "shared",
  "sessions.compact_at": "shared",
  "approval.mode": "shared",
  "approval.policy": "shared",
  "memory.nudge_every_turns": "shared",
  "memory.nudge_every_minutes": "shared",
  "memory.idle_refresh_minutes": "shared",

  // Copied at startup (handled by named hooks or converted to getters).
  "log.level": "log",
  "approval.allow": "approvalRules",
  "approval.ask": "approvalRules",
  "approval.deny": "approvalRules",
  "approval.timeout_seconds": "approvalTimeout",
  "approval.cron_timeout_seconds": "approvalTimeout",
  "runs.cleanup_progress": "webProgress",
  "memory.inject_max_notes": "recall",
  "memory.inject_max_bytes": "recall",
  "memory.generic_share": "recall",
  "reflect.max_chars": "reflect",
  "reflect.withheld_results": "reflect",
  "reflect.timeout_seconds": "reflect",
  "roles.*": "roles",
  "providers.*": "models",
  "models.*": "models",
  "env.RHO_WEB_USER": "webCredentials",
  "env.RHO_WEB_PASSWORD": "webCredentials",
};

const toSnake = (key: string): string => key.replace(/([A-Z])/g, "_$1").toLowerCase();

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const ao = a as Record<string, unknown>;
    const bo = b as Record<string, unknown>;
    const keys = new Set([...Object.keys(ao), ...Object.keys(bo)]);
    for (const k of keys) {
      if (!deepEqual(ao[k], bo[k])) return false;
    }
    return true;
  }
  return false;
}

function omitKeys(obj: unknown, omit: ReadonlySet<string>): unknown {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return obj;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!omit.has(k)) out[k] = v;
  }
  return out;
}

function diffSection(
  prefix: string,
  prevObj: object,
  nextObj: object,
  out: Set<string>,
  omit: ReadonlySet<string> = new Set(),
  fieldRename: Readonly<Record<string, string>> = {},
): void {
  const prev = prevObj as Record<string, unknown>;
  const next = nextObj as Record<string, unknown>;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (omit.has(k)) continue;
    if (!deepEqual(prev[k], next[k])) {
      const name = fieldRename[k] ?? toSnake(k);
      out.add(`${prefix}.${name}`);
    }
  }
}

function diffNamedEntries(
  prefix: string,
  prevObj: object,
  nextObj: object,
  out: Set<string>,
  omitPerEntry: ReadonlySet<string> = new Set(),
): void {
  const prev = prevObj as Record<string, unknown>;
  const next = nextObj as Record<string, unknown>;
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    const a = omitKeys(prev[k], omitPerEntry);
    const b = omitKeys(next[k], omitPerEntry);
    if (!deepEqual(a, b)) out.add(`${prefix}.${k}`);
  }
}

const PLATFORM_DERIVED = new Set(["token", "botToken", "appToken", "accessToken", "appSecret"]);
const WEB_DERIVED = new Set(["hostname", "port", "credentials", "missingCredential"]);
const SEARCH_DERIVED = new Set(["apiKey"]);
const SPEECH_DERIVED = new Set(["apiKey"]);
const SPEECH_RENAME = { timeoutMs: "timeout_seconds" } as const;

/** Returns sorted, deduplicated dotted snake_case config.toml keys that differ between prev and next. */
export function configChanges(prev: RhoConfig, next: RhoConfig): string[] {
  const out = new Set<string>();

  if (prev.timezone !== next.timezone) out.add("general.timezone");

  diffNamedEntries(
    "platforms",
    prev.platforms as Record<string, unknown>,
    next.platforms as Record<string, unknown>,
    out,
    PLATFORM_DERIVED,
  );
  diffSection(
    "web",
    prev.web as unknown as Record<string, unknown>,
    next.web as unknown as Record<string, unknown>,
    out,
    WEB_DERIVED,
  );
  diffSection(
    "search",
    prev.search as unknown as Record<string, unknown>,
    next.search as unknown as Record<string, unknown>,
    out,
    SEARCH_DERIVED,
  );

  for (const ep of ["stt", "tts"] as const) {
    const a = prev.speech[ep];
    const b = next.speech[ep];
    if (!a && !b) continue;
    if (!a || !b) {
      out.add(`speech.${ep}`);
    } else {
      diffSection(
        `speech.${ep}`,
        a as unknown as Record<string, unknown>,
        b as unknown as Record<string, unknown>,
        out,
        SPEECH_DERIVED,
        SPEECH_RENAME,
      );
    }
  }

  diffNamedEntries("acp.agents", prev.acp.agents, next.acp.agents, out);
  diffNamedEntries("a2a.agents", prev.a2a.agents, next.a2a.agents, out);
  diffSection("runs", prev.runs, next.runs, out);
  diffSection("goal", prev.goal, next.goal, out);
  diffSection("sessions", prev.sessions, next.sessions, out);
  diffNamedEntries("roles", prev.roles, next.roles, out);
  diffNamedEntries("models", prev.models, next.models, out);
  diffNamedEntries("providers", prev.providers, next.providers, out);
  diffSection("approval", prev.approval, next.approval, out);
  diffSection("cron", prev.cron, next.cron, out);
  diffSection("memory", prev.memory, next.memory, out);
  diffSection("reflect", prev.reflect, next.reflect, out);
  diffSection("log", prev.log, next.log, out);
  diffSection("experimental", prev.experimental, next.experimental, out);

  return [...out].sort();
}

/** Returns sorted `env.<NAME>` keys for every added, removed, or changed environment variable. */
export function envChanges(
  prev: Record<string, string | undefined>,
  next: Record<string, string | undefined>,
): string[] {
  const out: string[] = [];
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  for (const k of keys) {
    if (prev[k] !== next[k]) out.push(`env.${k}`);
  }
  return out.sort();
}

const LIVE_PATTERNS = Object.entries(LIVE_KEYS).filter(([k]) => k.endsWith(".*"));

/** Classifies dotted change keys into live (with how they apply) and restart-only. */
export function classifyChanges(
  keys: string[],
  isProviderKeyVar: (name: string) => boolean,
): { live: { key: string; how: LiveHow }[]; restart: string[] } {
  const live: { key: string; how: LiveHow }[] = [];
  const restart: string[] = [];
  for (const key of keys) {
    const exact = LIVE_KEYS[key];
    if (exact) {
      live.push({ key, how: exact });
      continue;
    }
    if (key.startsWith("env.")) {
      if (isProviderKeyVar(key.slice(4))) {
        live.push({ key, how: "providerKey" });
      } else {
        restart.push(key);
      }
      continue;
    }
    const pattern = LIVE_PATTERNS.find(([p]) => key.startsWith(p.slice(0, -1)));
    if (pattern) {
      live.push({ key, how: pattern[1] });
    } else {
      restart.push(key);
    }
  }
  restart.sort();
  return { live, restart };
}
