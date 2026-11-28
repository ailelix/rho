import type { Database } from "bun:sqlite";
import {
  rangeFor,
  usageByModel,
  usageBySource,
  usageDaily,
  usageTotals,
  type UsageDailyBucket,
  type UsageModelRow,
  type UsagePreset,
  type UsageSourceRow,
  type UsageTotals,
} from "../store/usage.ts";
import { json, type WebRequestContext } from "./server.ts";

export const STATS_RANGES: readonly UsagePreset[] = ["24h", "7d", "30d", "all"];
export const STATS_GROUP_BY = ["provider", "model"] as const;
export type StatsGroupBy = (typeof STATS_GROUP_BY)[number];

export interface UsageReport {
  range: UsagePreset;
  by: StatsGroupBy;
  timeZone: string;
  totals: UsageTotals;
  daily: UsageDailyBucket[];
  byModel: UsageModelRow[];
  bySource: UsageSourceRow[];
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
  return {
    range,
    by,
    timeZone,
    totals: usageTotals(db, r),
    daily: usageDaily(db, r, by, timeZone),
    byModel: usageByModel(db, r),
    bySource: usageBySource(db, r),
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
