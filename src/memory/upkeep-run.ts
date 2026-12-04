import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { log as defaultLog, type Logger } from "../log.ts";
import type { MetaStore } from "../store/db.ts";
import { isExpired, todayIn } from "./expiry.ts";
import { MEMORY_NAMES, type MemoryPaths } from "./files.ts";
import { collectUpkeepMaterial, UPKEEP_PROMPT } from "./upkeep.ts";

export const UPKEEP_MANUAL_LAST_KEY = "upkeep_manual_last";
export const UPKEEP_MANUAL_SUCCESS_KEY = "upkeep_manual_last_success";

const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
export const RUN_RETENTION_MS = 90 * DAY_MS;
export const ACTIVITY_RETENTION_MS = 30 * DAY_MS;

/** Where retention deletes old Activity rows; supplied by the gateway so this module imports no stores. */
export interface ActivityRetention {
  pruneRuns(before: number): number;
  pruneApprovals(before: number): number;
  pruneWatchHistory(before: number /** ms */): number;
}

/** Nightly upkeep's code side: run records 90 days, approval records and Watch history 30 days. */
export function pruneActivity(o: ActivityRetention, now = Date.now()): { runs: number; approvals: number; watch: number } {
  return {
    runs: o.pruneRuns(now - RUN_RETENTION_MS),
    approvals: o.pruneApprovals(now - ACTIVITY_RETENTION_MS),
    watch: o.pruneWatchHistory(now - ACTIVITY_RETENTION_MS),
  };
}

export interface UpkeepTaskOptions {
  since: Date;
  body?: string;
  preGrants?: string[];
  roleName?: string;
  cronEntryId?: string;
  /** The memory files and the owner's zone; expiry deletion needs both and runs before any model call. */
  paths: MemoryPaths;
  timeZone: string;
  now?: Date;
  log?: Logger;
}

export type MemoryExpiryCounts = { memory: number; user: number };

/**
 * Removes expired lines from both memory files in code. Only a line with a valid past `until` goes; headers,
 * prose, and facts without one stay. Writes a file only when something in it changed.
 */
export function pruneExpiredMemory(o: { paths: MemoryPaths; timeZone: string; now?: Date; log?: Logger }): MemoryExpiryCounts {
  const today = todayIn(o.timeZone, o.now ?? new Date());
  const log = o.log ?? defaultLog;
  const removed: MemoryExpiryCounts = { memory: 0, user: 0 };
  for (const name of MEMORY_NAMES) {
    let text: string;
    try {
      text = readFileSync(o.paths[name], "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`memory expiry: cannot read ${o.paths[name]}: ${(e as Error).message}`, "memory");
      continue;
    }
    const lines = text.split("\n");
    const kept = lines.filter((line) => !isExpired(line, today));
    const count = lines.length - kept.length;
    if (count === 0) continue;
    try {
      writeFileSync(o.paths[name], kept.join("\n"));
    } catch (e) {
      log.warn(`memory expiry: cannot write ${o.paths[name]}: ${(e as Error).message}`, "memory");
      continue;
    }
    removed[name] = count;
    log.info(`memory expiry: removed ${count} expired line${count === 1 ? "" : "s"} from ${basename(o.paths[name])}`, "memory");
  }
  return removed;
}

export type RunUpkeepUnattended = (
  prompt: string,
  o: { preGrants: string[]; roleName: string; cronEntryId?: string },
) => Promise<string>;

/**
 * Removes expired memory lines, then collects recent conversation material since `o.since` and runs an
 * unattended upkeep pass through `runUnattended`, skipping the model call when there are no new messages.
 * The deletion is code-side: it happens before the model and whether or not the model runs.
 */
export async function runUpkeepTask(
  dataDir: string,
  runUnattended: RunUpkeepUnattended,
  o: UpkeepTaskOptions,
): Promise<string | { skipped: string }> {
  pruneExpiredMemory({
    paths: o.paths,
    timeZone: o.timeZone,
    ...(o.now ? { now: o.now } : {}),
    ...(o.log ? { log: o.log } : {}),
  });
  const mat = collectUpkeepMaterial({ root: dataDir, since: o.since });
  if (mat.messageCount === 0) return { skipped: "no new messages since last upkeep" };
  const roleName = o.roleName ?? "memory";
  return runUnattended(`${o.body ?? UPKEEP_PROMPT}\n\n${mat.text}`, {
    preGrants: o.preGrants ?? [],
    roleName,
    ...(o.cronEntryId ? { cronEntryId: o.cronEntryId } : {}),
  });
}

/**
 * Runs a manual upkeep pass outside the cron scheduler and records its status, output, timestamp,
 * and last-success watermark in `metaStore` (defaulting to a 24 h lookback window).
 */
export async function runManualUpkeep(o: {
  metaStore: MetaStore;
  run: (since: Date) => Promise<string | { skipped: string }>;
  now?: () => number;
}): Promise<string | { skipped: string }> {
  const now = o.now ?? Date.now;
  const lastManualSuccess = Number(o.metaStore.get(UPKEEP_MANUAL_SUCCESS_KEY) ?? "0");
  const at = now();
  const since = lastManualSuccess > 0 ? new Date(lastManualSuccess) : new Date(at - DEFAULT_WINDOW_MS);
  try {
    const outcome = await o.run(since);
    const skipped = typeof outcome === "object" && outcome !== null && "skipped" in outcome;
    const status = skipped ? "skipped" : "done";
    const output = skipped ? outcome.skipped : String(outcome);
    o.metaStore.set(UPKEEP_MANUAL_LAST_KEY, JSON.stringify({ id: "manual", at, status, output }));
    if (!skipped) o.metaStore.set(UPKEEP_MANUAL_SUCCESS_KEY, String(at));
    return outcome;
  } catch (err) {
    const output = err instanceof Error ? err.message : String(err);
    o.metaStore.set(UPKEEP_MANUAL_LAST_KEY, JSON.stringify({ id: "manual", at, status: "failed", output }));
    throw err;
  }
}
