import type { Database } from "bun:sqlite";
import { entryName } from "../cron/store.ts";
import {
  rangeFor,
  usageByModel,
  usageBySource,
  usageDaily,
  usageTotals,
  type UsageDailyBucket,
  type UsageModelRow,
  type UsagePreset,
  type UsageSource,
  type UsageTotals,
} from "../store/usage.ts";
import { json, type WebRequestContext } from "./server.ts";

/** A cron entry's usage outlives the entry; once it is deleted its rows are labelled this. */
const DELETED_ENTRY_LABEL = "(deleted entry)";

export const STATS_RANGES: readonly UsagePreset[] = ["24h", "7d", "30d", "all"];
export const STATS_GROUP_BY = ["provider", "model"] as const;
export type StatsGroupBy = (typeof STATS_GROUP_BY)[number];

export interface StatsCronBreakdown {
  cronEntryId: string | null;
  label: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
}

export interface StatsSourceRow {
  source: UsageSource;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
  entries?: StatsCronBreakdown[];
}

export interface UsageReport {
  range: UsagePreset;
  by: StatsGroupBy;
  timeZone: string;
  totals: UsageTotals;
  daily: UsageDailyBucket[];
  byModel: UsageModelRow[];
  bySource: StatsSourceRow[];
}

export function buildUsageReport(
  db: Database,
  opts: { range?: string; by?: string; timeZone?: string; now?: number } = {},
): UsageReport | { error: string } {
  const range = (opts.range ?? "7d") as UsagePreset;
  if (!STATS_RANGES.includes(range)) {
    return { error: `Invalid range: ${opts.range}` };
  }
  const by = (opts.by ?? "provider") as StatsGroupBy;
  if (!STATS_GROUP_BY.includes(by)) {
    return { error: `Invalid group-by: ${opts.by}` };
  }
  const timeZone = opts.timeZone || "UTC";
  const r = rangeFor(range, opts.now ?? Date.now());
  const bySource: StatsSourceRow[] = usageBySource(db, r).map((row) => ({
    source: row.source,
    input: row.input,
    output: row.output,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    reasoning: row.reasoning,
    cost: row.cost,
    calls: row.calls,
    ...(row.entries
      ? {
          entries: row.entries.map((e) => ({
            cronEntryId: e.cronEntryId,
            label: e.body === null ? DELETED_ENTRY_LABEL : entryName({ ...(e.name ? { name: e.name } : {}), body: e.body }),
            input: e.input,
            output: e.output,
            cacheRead: e.cacheRead,
            cacheWrite: e.cacheWrite,
            reasoning: e.reasoning,
            cost: e.cost,
            calls: e.calls,
          })),
        }
      : {}),
  }));
  return {
    range,
    by,
    timeZone,
    totals: usageTotals(db, r),
    daily: usageDaily(db, r, by, timeZone),
    byModel: usageByModel(db, r),
    bySource,
  };
}

export function handleUsageApi(ctx: WebRequestContext, db: Database, timeZone: string): Response | undefined {
  if (ctx.url.pathname !== "/api/usage" || ctx.req.method !== "GET") return undefined;
  const range = ctx.url.searchParams.get("range") ?? undefined;
  const by = ctx.url.searchParams.get("by") ?? undefined;
  const result = buildUsageReport(db, { range, by, timeZone });
  if ("error" in result) return json(result, 400);
  return json(result);
}
