/**
 * One watch check: gate, split, dedup, triage, then the notice and the rows the next owner message picks up.
 * The scheduler owns posting and the trigger record; this module owns the rules and returns the notices to post.
 */
import type { Logger } from "../../log.ts";
import { entryName, type CronEntry } from "../store.ts";
import type { GateResult } from "./gate.ts";
import { itemHash, newItems, splitItems } from "./items.ts";
import type { WatchStore } from "./store.ts";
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

const WEBHOOK_DEDUP_WINDOW_MS = 10 * 60_000;

/**
 * Triages one received webhook payload as a single watch item, with optional 10-minute deduplication
 * (`entry.dedup !== false`) and no gate or baseline state.
 */
export async function runWebhookWatchCheck(
  o: Omit<WatchCheckOptions, "gate"> & { payload: string; triggerId: string },
): Promise<WatchCheckOutcome & { skipped?: string }> {
  const { store, entry, now } = o;
  const name = entryName(entry);
  const dedup = entry.dedup !== false;
  const hash = itemHash(o.payload);
  if (dedup) {
    const since = new Date(now.getTime() - WEBHOOK_DEDUP_WINDOW_MS);
    if (store.seenSince(entry.id, [hash], since).has(hash)) {
      const reason = "duplicate of an event in the last 10 minutes";
      return { status: "done", output: reason, notices: [], skipped: reason };
    }
  }
  store.setChecked(entry.id, now);
  const item = cutToBytes(o.payload, ITEM_MAX_BYTES);
  let results: TriageResult[];
  try {
    results = await o.triage(entry, [item], o.runId);
    if (results.length !== 1) throw new Error(`triage answered ${results.length} of 1 items`);
  } catch (e) {
    const why = errMsg(e);
    o.log?.warn(`watch ${entry.id} webhook triage failed: ${why}`, "cron");
    return {
      status: "failed",
      output: why,
      notices: [`⚠️ Watch ${name}: could not judge a webhook event: ${why}`],
    };
  }
  if (dedup) store.markSeen(entry.id, [hash], now);
  const r = results[0]!;
  store.addHistory([{
    entryId: entry.id,
    at: now,
    item: cutToBytes(r.item, ITEM_MAX_BYTES),
    important: r.important,
    summary: r.summary,
  }]);
  if (!r.important) {
    return { status: "done", output: "1 new, none important", notices: [] };
  }
  const notice = `🔔 Watch ${name}:\n- ${r.summary || cutToBytes(r.item, 200)}`;
  store.setNoticed(entry.id, now);
  store.queuePending([{
    entryId: entry.id,
    at: now,
    text: cutToBytes(r.item, ITEM_MAX_BYTES),
  }], entry.place);
  return { status: "done", output: notice, notices: [notice] };
}
