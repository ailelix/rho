import type { MetaStore } from "../store/db.ts";
import { collectUpkeepMaterial, UPKEEP_PROMPT } from "./upkeep.ts";

export const UPKEEP_MANUAL_LAST_KEY = "upkeep_manual_last";
export const UPKEEP_MANUAL_SUCCESS_KEY = "upkeep_manual_last_success";

const DEFAULT_WINDOW_MS = 24 * 60 * 60_000;

export interface UpkeepTaskOptions {
  since: Date;
  body?: string;
  preGrants?: string[];
  roleName?: string;
  cronEntryId?: string;
}

export type RunUpkeepUnattended = (
  prompt: string,
  o: { preGrants: string[]; roleName: string; cronEntryId?: string },
) => Promise<string>;

/**
 * Collects recent conversation material since `o.since` and runs an unattended upkeep pass through
 * `runUnattended`, skipping the model call when there are no new messages.
 */
export async function runUpkeepTask(
  dataDir: string,
  runUnattended: RunUpkeepUnattended,
  o: UpkeepTaskOptions,
): Promise<string | { skipped: string }> {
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
