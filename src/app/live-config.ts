import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { LiveHow } from "../config/live.ts";
import { ConfigError, type RhoConfig } from "../config/load.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { providerKeyEnvs } from "../models/choices.ts";
import { resolveRoles, unaliasRoles, type ResolvedRole } from "../models/roles.ts";
import { findModel, writeModelsJson } from "../models/runtime.ts";

export type LiveSubHook = "roles" | "models" | "providerKey";

export interface LiveTarget {
  cfg: RhoConfig;
  log: Logger;
  approvals: { setConfigRules(c: RhoConfig["approval"]): void };
  hooks: Partial<Record<LiveSubHook, (next: RhoConfig, keys: string[], env: Record<string, string | undefined>) => Promise<void>>>;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function syncRecord<T>(dst: Record<string, T>, src: Record<string, T>): void {
  for (const k of Object.keys(dst)) if (!(k in src)) delete dst[k];
  Object.assign(dst, src);
}

/** Validates every configured role's primary and fallback models against the runtime and configured providers. */
export function validateRoleModels(
  runtime: ModelRuntime,
  roles: ReturnType<typeof resolveRoles>,
  opts: { approvalDecision?: boolean; providers?: Record<string, { baseUrl?: string }>; log?: Logger } = {},
): void {
  const logger = opts.log ?? defaultLog;
  for (const [name, r] of roles) {
    if (!r) continue;
    const isDecisionRole = Boolean(opts.approvalDecision && name === "approval");
    for (const ref of [r.primary, ...r.fallback]) {
      if (isDecisionRole) {
        const baseUrl = opts.providers?.[ref.provider]?.baseUrl ?? runtime.getProvider(ref.provider)?.baseUrl;
        if (!baseUrl) {
          throw new ConfigError(`roles.${name}: unknown provider "${ref.provider}" (no base URL for Decisions API)`);
        }
      } else {
        try { findModel(runtime, ref); } catch (e) { throw new ConfigError(`roles.${name}: ${(e as Error).message}`); }
      }
    }
    for (const ref of r.fallback) {
      if (!runtime.getProviderAuthStatus(ref.provider).configured) {
        logger.warn(`roles.${name}: fallback ${ref.provider}/${ref.model} has no credentials for provider ${ref.provider}; it will be skipped`, "serve");
      }
    }
  }
}

export interface GatewayLiveHooksDeps {
  cfg: RhoConfig;
  agentDir: string;
  runtime: ModelRuntime;
  roles: Map<string, ResolvedRole | null>;
  catalog: { refresh(force?: boolean): Promise<void> };
  log: Logger;
  onVisionRoleChanged?: (role: ResolvedRole) => void;
}

/** Builds the gateway's live hooks for provider API keys, custom providers/models, and role assignments. */
export function createGatewayLiveHooks(deps: GatewayLiveHooksDeps): LiveTarget["hooks"] {
  const { cfg, agentDir, runtime, roles, catalog, log, onVisionRoleChanged } = deps;
  return {
    async models(next) {
      await writeModelsJson(agentDir, next.providers, next.models);
      await runtime.refresh({ allowNetwork: false });
      syncRecord(cfg.providers, next.providers);
      syncRecord(cfg.models, next.models);
      void catalog.refresh(true).catch(() => {});
    },
    async providerKey(next, keys, env) {
      const rtProviders = runtime.getProviders();
      for (const key of keys) {
        const varName = key.slice(4);
        const val = env[varName];
        const ids = new Set<string>();
        for (const p of rtProviders) {
          const defaultEnv = (p.auth as { apiKey?: { envVar?: string } } | undefined)?.apiKey?.envVar;
          const nextOverride = next.providers[p.id]?.apiKeyEnv;
          const prevOverride = cfg.providers[p.id]?.apiKeyEnv;
          const envs = new Set<string>([
            ...(providerKeyEnvs(p.id) ?? []),
            ...(defaultEnv ? [defaultEnv] : []),
            ...(nextOverride ? [nextOverride] : []),
            ...(prevOverride ? [prevOverride] : []),
          ]);
          if (envs.has(varName)) ids.add(p.id);
        }
        for (const [id, p] of Object.entries(next.providers)) {
          if (p.apiKeyEnv === varName) ids.add(id);
        }
        for (const [id, p] of Object.entries(cfg.providers)) {
          if (p.apiKeyEnv === varName) ids.add(id);
        }
        for (const id of ids) {
          if (val) await runtime.setRuntimeApiKey(id, val);
          else await runtime.removeRuntimeApiKey(id);
        }
      }
    },
    async roles(next) {
      const nextRoles = unaliasRoles(resolveRoles(next.roles, { approvalDecision: cfg.experimental.approvalDecision }));
      validateRoleModels(runtime, nextRoles, {
        approvalDecision: cfg.experimental.approvalDecision,
        providers: next.providers,
        log,
      });
      for (const [name, nextRole] of nextRoles) {
        const cur = roles.get(name);
        if (cur && nextRole) {
          cur.primary = nextRole.primary;
          cur.fallback = [...nextRole.fallback];
        } else {
          roles.set(name, nextRole);
        }
      }
      const nextVision = nextRoles.get("vision");
      if (nextVision) onVisionRoleChanged?.(nextVision);
      cfg.roles = next.roles;
    },
  };
}

const COPY_FIELD: Record<string, (dst: RhoConfig, src: RhoConfig) => void> = {
  "runs.max_turns": (d, s) => { d.runs.maxTurns = s.runs.maxTurns; },
  "runs.max_minutes": (d, s) => { d.runs.maxMinutes = s.runs.maxMinutes; },
  "runs.progress_every": (d, s) => { d.runs.progressEvery = s.runs.progressEvery; },
  "runs.progress": (d, s) => { d.runs.progress = s.runs.progress; },
  "runs.busy_input": (d, s) => { d.runs.busyInput = s.runs.busyInput; },
  "runs.cleanup_progress": (d, s) => { d.runs.cleanupProgress = s.runs.cleanupProgress; },
  "goal.max_rounds": (d, s) => { d.goal.maxRounds = s.goal.maxRounds; },
  "goal.max_hours": (d, s) => { d.goal.maxHours = s.goal.maxHours; },
  "sessions.idle_dispose_minutes": (d, s) => { d.sessions.idleDisposeMinutes = s.sessions.idleDisposeMinutes; },
  "sessions.compact_at": (d, s) => { d.sessions.compactAt = s.sessions.compactAt; },
  "approval.mode": (d, s) => { d.approval.mode = s.approval.mode; },
  "approval.policy": (d, s) => { d.approval.policy = s.approval.policy; },
  "approval.timeout_seconds": (d, s) => { d.approval.timeoutSeconds = s.approval.timeoutSeconds; },
  "approval.cron_timeout_seconds": (d, s) => { d.approval.cronTimeoutSeconds = s.approval.cronTimeoutSeconds; },
  "approval.allow": (d, s) => { d.approval.allow = [...s.approval.allow]; },
  "approval.ask": (d, s) => { d.approval.ask = [...s.approval.ask]; },
  "approval.deny": (d, s) => { d.approval.deny = [...s.approval.deny]; },
  "memory.nudge_every_turns": (d, s) => { d.memory.nudgeEveryTurns = s.memory.nudgeEveryTurns; },
  "memory.nudge_every_minutes": (d, s) => { d.memory.nudgeEveryMinutes = s.memory.nudgeEveryMinutes; },
  "memory.idle_refresh_minutes": (d, s) => { d.memory.idleRefreshMinutes = s.memory.idleRefreshMinutes; },
  "memory.inject_max_notes": (d, s) => { d.memory.injectMaxNotes = s.memory.injectMaxNotes; },
  "memory.inject_max_bytes": (d, s) => { d.memory.injectMaxBytes = s.memory.injectMaxBytes; },
  "memory.generic_share": (d, s) => { d.memory.genericShare = s.memory.genericShare; },
  "reflect.max_chars": (d, s) => { d.reflect.maxChars = s.reflect.maxChars; },
  "reflect.withheld_results": (d, s) => { d.reflect.withheldResults = [...s.reflect.withheldResults]; },
  "reflect.timeout_seconds": (d, s) => { d.reflect.timeoutSeconds = s.reflect.timeoutSeconds; },
  "log.level": (d, s) => { d.log.level = s.log.level; },
};

/** Applies classified live config/env changes to the running gateway, returning any keys whose hook failed. */
export async function applyLiveConfig(
  target: LiveTarget,
  next: RhoConfig,
  live: { key: string; how: LiveHow }[],
  env: Record<string, string | undefined>,
): Promise<{ failed: { key: string; error: string }[] }> {
  const failed: { key: string; error: string }[] = [];
  const approvalKeys: string[] = [];
  const hookGroups: Record<LiveSubHook, string[]> = { roles: [], models: [], providerKey: [] };

  for (const { key, how } of live) {
    if (how === "shared" || how === "approvalTimeout" || how === "webProgress" || how === "recall" || how === "reflect") {
      COPY_FIELD[key]?.(target.cfg, next);
      continue;
    }
    if (how === "webCredentials") {
      continue;
    }
    if (how === "log") {
      try {
        target.log.setLevel(next.log.level);
        COPY_FIELD[key]?.(target.cfg, next);
      } catch (e) {
        const error = errMsg(e);
        target.log.warn(`live apply ${key} failed: ${error}`, "config");
        failed.push({ key, error });
      }
      continue;
    }
    if (how === "approvalRules") {
      approvalKeys.push(key);
      continue;
    }
    hookGroups[how].push(key);
  }

  if (approvalKeys.length > 0) {
    try {
      target.approvals.setConfigRules(next.approval);
      for (const key of approvalKeys) COPY_FIELD[key]?.(target.cfg, next);
    } catch (e) {
      const error = errMsg(e);
      target.log.warn(`live apply ${approvalKeys.join(", ")} failed: ${error}`, "config");
      for (const key of approvalKeys) failed.push({ key, error });
    }
  }

  for (const how of ["models", "providerKey", "roles"] as const) {
    const keys = hookGroups[how];
    if (keys.length === 0) continue;
    const fn = target.hooks[how];
    if (!fn) {
      for (const key of keys) failed.push({ key, error: "not live in this process" });
      continue;
    }
    try {
      await fn(next, keys, env);
    } catch (e) {
      const error = errMsg(e);
      target.log.warn(`live apply ${keys.join(", ")} failed: ${error}`, "config");
      for (const key of keys) failed.push({ key, error });
    }
  }

  return { failed };
}
