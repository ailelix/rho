/**
 * One watch check: gate, split, dedup, triage, then the notice and the rows the next owner message picks up.
 * The scheduler owns posting and the trigger record; this module owns the rules and returns the notices to post.
 */
import type { Logger } from "../../log.ts";
import { entryName, type CronEntry } from "../store.ts";
import type { GateResult } from "./gate.ts";
import { itemHash, newItems, splitItems } from "./items.ts";
import { HISTORY_RETENTION_MS, type WatchStore } from "./store.ts";
import { cutToBytes, ITEM_MAX_BYTES, MAX_ITEMS, type TriageResult } from "./triage.ts";

export type WatchGate = (entry: CronEntry) => Promise<GateResult>;
export type WatchTriage = (entry: CronEntry, items: readonly string[], runId?: string) => Promise<TriageResult[]>;

export interface WatchCheckOptions {
  store: WatchStore;
  entry: CronEntry;
  now: Date;
  gate: WatchGate;
  triage: WatchTriage;
  /** Activity's row for this check, so triage usage joins it. */
  runId?: string;
  log?: Logger;
}

export interface WatchCheckOutcome {
  status: "done" | "failed";
  /** The trigger's output: a notice's text, "N new, none important", or the failure reason. */
  output: string;
  /** Messages to post through the cron post path; their ids become the trigger's message ids. */
  notices: string[];
}

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Runs one check. Never throws: every failure becomes a status and, for a gate failure, a notice. */
export async function runWatchCheck(o: WatchCheckOptions): Promise<WatchCheckOutcome> {
  const { store, entry, now } = o;
  const name = entryName(entry);
  const previous = store.state(entry.id);
  const gate = await o.gate(entry);
  const notices: string[] = [];
  if (!gate.ok) {
    store.setGate(entry.id, false, gate.error, now);
    // One notice per change from OK to failing; an unset state (a watch made before this check) counts as OK.
    if (previous?.gateOk !== false) notices.push(`⚠️ Watch ${name}: ${gate.error}`);
    return { status: "failed", output: gate.error, notices };
  }
  if (previous?.gateOk === false) notices.push(`✅ Watch ${name} is working again`);
  store.setGate(entry.id, true, undefined, now);

  const gateType = entry.gate!.type;
  const all = splitItems(gate.output, gateType);
  const seen = store.seen(entry.id, all.map(itemHash));
  const fresh = newItems(all, (h) => seen.has(h), MAX_ITEMS);
  store.pruneHistory(entry.id, new Date(now.getTime() - HISTORY_RETENTION_MS));
  if (fresh.length === 0) return { status: "done", output: "", notices };

  let results: TriageResult[];
  try {
    results = await o.triage(entry, fresh.map((f) => f.item), o.runId);
    if (results.length !== fresh.length) throw new Error(`triage answered ${results.length} of ${fresh.length} items`);
  } catch (e) {
    const why = errMsg(e);
    o.log?.warn(`watch ${entry.id} triage failed: ${why}`, "cron");
    // The items stay unseen, so the next check retries them. A triage failure is not a gate failure.
    return { status: "failed", output: why, notices };
  }

  store.markSeen(entry.id, fresh.map((f) => f.hash), now);
  store.addHistory(results.map((r) => ({
    entryId: entry.id,
    at: now,
    item: cutToBytes(r.item, ITEM_MAX_BYTES),
    important: r.important,
    summary: r.summary,
  })));
  const important = results.filter((r) => r.important);
  if (important.length === 0) {
    return { status: "done", output: `${fresh.length} new, none important`, notices };
  }
  const notice = [`🔔 Watch ${name}:`, ...important.map((r) => `- ${r.summary || cutToBytes(r.item, 200)}`)].join("\n");
  notices.push(notice);
  store.setNoticed(entry.id, now);
  // The raw important items wait for the place's next owner message; the notice itself carries only summaries.
  store.queuePending(important.map((r) => ({
    entryId: entry.id,
    at: now,
    text: cutToBytes(r.item, ITEM_MAX_BYTES),
  })), entry.place);
  return { status: "done", output: notice, notices };
}
