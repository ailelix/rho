import { readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { log as defaultLog, type Logger } from "../log.ts";
import type { MetaStore } from "../store/db.ts";
import { isExpired, todayIn } from "./expiry.ts";
import { MEMORY_NAMES, type MemoryPaths } from "./files.ts";
import { parseNote, SLUG_RE, type NoteIndex } from "./notes.ts";
import { collectUpkeepMaterial, notesIndexText, UPKEEP_PROMPT } from "./upkeep.ts";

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
  notes?: { index: NoteIndex; dir: string; genericShare: number };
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

export function pruneExpiredNotes(o: { dir: string; timeZone: string; now?: Date; log?: Logger }): { lines: number; deleted: number } {
  const today = todayIn(o.timeZone, o.now ?? new Date());
  const log = o.log ?? defaultLog;
  let names: string[];
  try {
    names = readdirSync(o.dir);
  } catch {
    return { lines: 0, deleted: 0 };
  }

  let totalLines = 0;
  let deleted = 0;
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const slug = name.slice(0, -3);
    if (!SLUG_RE.test(slug)) continue;
    const fullPath = join(o.dir, name);
    try {
      if (!statSync(fullPath).isFile()) continue;
    } catch {
      continue;
    }

    let raw: string;
    try {
      raw = readFileSync(fullPath, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") log.warn(`note expiry: cannot read ${fullPath}: ${(e as Error).message}`, "memory");
      continue;
    }

    const parsed = parseNote(raw, slug);
    if (!parsed.ok) continue;

    const hasBom = raw.startsWith("\uFEFF");
    const withoutBom = hasBom ? raw.slice(1) : raw;
    const eol = withoutBom.includes("\r\n") ? "\r\n" : "\n";
    const lines = withoutBom.replace(/\r\n?/g, "\n").split("\n");

    let fmEnd = 0;
    if (/^---[ \t]*$/.test(lines[0] ?? "")) {
      for (let i = 1; i < lines.length; i++) {
        if (/^---[ \t]*$/.test(lines[i]!)) {
          fmEnd = i + 1;
          break;
        }
      }
    }

    const fmLines = lines.slice(0, fmEnd);
    const bodyLines = lines.slice(fmEnd);
    const keptBody = bodyLines.filter((line) => !isExpired(line, today));
    const removed = bodyLines.length - keptBody.length;
    const nextText = (hasBom ? "\uFEFF" : "") + [...fmLines, ...keptBody].join(eol);
    const parsedAfter = parseNote(nextText, slug);

    if (parsedAfter.ok && parsedAfter.facts.length === 0) {
      try {
        unlinkSync(fullPath);
        deleted++;
        totalLines += removed;
        log.info(`memory expiry: deleted empty note ${name}`, "memory");
      } catch (e) {
        log.warn(`note expiry: cannot delete ${fullPath}: ${(e as Error).message}`, "memory");
      }
      continue;
    }

    if (removed === 0) continue;
    try {
      writeFileSync(fullPath, nextText);
      totalLines += removed;
      log.info(`memory expiry: removed ${removed} expired line${removed === 1 ? "" : "s"} from ${name}`, "memory");
    } catch (e) {
      log.warn(`note expiry: cannot write ${fullPath}: ${(e as Error).message}`, "memory");
    }
  }
  return { lines: totalLines, deleted };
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
  if (o.notes) {
    pruneExpiredNotes({
      dir: o.notes.dir,
      timeZone: o.timeZone,
      ...(o.now ? { now: o.now } : {}),
      ...(o.log ? { log: o.log } : {}),
    });
  }
  const mat = collectUpkeepMaterial({ root: dataDir, since: o.since });
  if (mat.messageCount === 0) return { skipped: "no new messages since last upkeep" };
  const roleName = o.roleName ?? "memory";
  const idx = o.notes ? `\n\n${notesIndexText(o.notes.index, o.notes.genericShare)}` : "";
  return runUnattended(`${o.body ?? UPKEEP_PROMPT}\n\n${mat.text}${idx}`, {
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
