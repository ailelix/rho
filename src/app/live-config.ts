import type { LiveHow } from "../config/live.ts";
import type { RhoConfig } from "../config/load.ts";
import type { Logger } from "../log.ts";

export type LiveSubHook = "roles" | "models" | "providerKey";

export interface LiveTarget {
  cfg: RhoConfig;
  log: Logger;
  approvals: { setConfigRules(c: RhoConfig["approval"]): void };
  hooks: Partial<Record<LiveSubHook, (next: RhoConfig, keys: string[], env: Record<string, string | undefined>) => Promise<void>>>;
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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

  for (const how of ["providerKey", "models", "roles"] as const) {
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
