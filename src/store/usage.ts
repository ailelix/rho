import type { Usage } from "@earendil-works/pi-ai";
import type { Database } from "bun:sqlite";
import { log as defaultLog, type Logger } from "../log.ts";

/** All model-call sources recorded in the usage ledger. */
export const USAGE_SOURCES = [
  "attached",
  "detached",
  "subagent",
  "cron",
  "watch",
  "upkeep",
  "install",
  "approval",
  "title",
  "reflect",
  "vision",
  "compaction",
  "btw",
] as const;

export type UsageSource = (typeof USAGE_SOURCES)[number];

export interface UsageRow {
  at?: number;
  provider: string;
  model: string;
  source: UsageSource;
  role?: string | null;
  sessionId?: string | null;
  cronEntryId?: string | null;
  /** The run this call belongs to (Activity's token/cost join); null for a call outside any run. */
  runId?: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
}

export interface UsageCallEvent {
  at?: number;
  provider: string;
  model: string;
  source: UsageSource;
  role?: string | null;
  sessionId?: string | null;
  cronEntryId?: string | null;
  /** The run this call belongs to (Activity's token/cost join); null for a call outside any run. */
  runId?: string | null;
  usage: Usage;
  modelPricing?: ModelPricing | undefined;
}

export type UsageSink = (ev: UsageCallEvent) => void;

export interface ModelPricing {
  cost?: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    tiers?: { input: number; output: number; cacheRead: number; cacheWrite: number }[];
  };
}

export interface UsageRange {
  since?: number;
  until?: number;
}

export type UsagePreset = "24h" | "7d" | "30d" | "all";

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
  cacheRate: number | null;
}

export interface UsageDailySeries {
  key: string;
  provider?: string;
  model?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
}

export interface UsageDailyBucket {
  date: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
  series: UsageDailySeries[];
}

export interface UsageModelRow {
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cacheRate: number | null;
  cost: number | null;
  calls: number;
}

export interface UsageCronBreakdown {
  cronEntryId: string | null;
  name: string | null;
  body: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
}

export interface UsageSourceRow {
  source: UsageSource;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  cost: number | null;
  calls: number;
  entries?: UsageCronBreakdown[];
}

const LOG_WINDOW_MS = 60_000;
let lastWriteErrorAt = -Infinity;

function hasPrice(model: ModelPricing | undefined): boolean {
  const c = model?.cost;
  if (!c) return false;
  if (c.input > 0 || c.output > 0 || c.cacheRead > 0 || c.cacheWrite > 0) return true;
  return (c.tiers ?? []).some((t) => t.input > 0 || t.output > 0 || t.cacheRead > 0 || t.cacheWrite > 0);
}

/**
 * Extracts cost for storage: null when pi reported 0 and the model has no known price
 * (an unpriced relay or custom model means "unknown", not "free").
 */
export function usageCostFrom(usage: Usage, model: ModelPricing | undefined): number | null {
  const total = usage.cost?.total ?? 0;
  if (total === 0 && !usage.cost?.totalFromProvider && !hasPrice(model)) return null;
  return total;
}

/** Records one usage row into `rho.db`. Skips all-zero calls and never throws into a run. */
export function recordUsage(
  db: Database,
  row: UsageRow,
  opts: { logger?: Logger; now?: () => number } = {},
): void {
  const input = row.input || 0;
  const output = row.output || 0;
  const cacheRead = row.cacheRead || 0;
  const cacheWrite = row.cacheWrite || 0;
  const reasoning = row.reasoning || 0;
  if (input <= 0 && output <= 0 && cacheRead <= 0 && cacheWrite <= 0 && reasoning <= 0) return;

  const now = opts.now ?? Date.now;
  const at = row.at ?? now();
  try {
    db.query(
      `INSERT INTO usage(at, provider, model, source, role, session_id, cron_entry_id, run_id, input, output, cache_read, cache_write, reasoning, cost)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      at,
      row.provider,
      row.model,
      row.source,
      row.role ?? null,
      row.sessionId ?? null,
      row.cronEntryId ?? null,
      row.runId ?? null,
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      row.cost,
    );
  } catch (e) {
    const t = now();
    if (t < lastWriteErrorAt || t - lastWriteErrorAt >= LOG_WINDOW_MS) {
      lastWriteErrorAt = t;
      (opts.logger ?? defaultLog).warn(`usage insert failed: ${e instanceof Error ? e.message : String(e)}`, "usage");
    }
  }
}

/** Records a pi `Usage` object from a model call event into `db`. */
export function recordUsageEvent(
  db: Database,
  ev: UsageCallEvent,
  opts?: { logger?: Logger; now?: () => number },
): void {
  const u = ev.usage;
  recordUsage(
    db,
    {
      ...(ev.at !== undefined ? { at: ev.at } : {}),
      provider: ev.provider,
      model: ev.model,
      source: ev.source,
      role: ev.role ?? null,
      sessionId: ev.sessionId ?? null,
      cronEntryId: ev.cronEntryId ?? null,
      runId: ev.runId ?? null,
      input: u.input ?? 0,
      output: u.output ?? 0,
      cacheRead: u.cacheRead ?? 0,
      cacheWrite: u.cacheWrite ?? 0,
      reasoning: u.reasoning ?? 0,
      cost: usageCostFrom(u, ev.modelPricing),
    },
    opts,
  );
}

const DAY_MS = 24 * 60 * 60_000;

/** Returns `{ since, until }` epoch-ms bounds for the statistics page range presets. */
export function rangeFor(preset: UsagePreset, now = Date.now()): UsageRange {
  switch (preset) {
    case "24h": return { since: now - DAY_MS, until: now };
    case "7d": return { since: now - 7 * DAY_MS, until: now };
    case "30d": return { since: now - 30 * DAY_MS, until: now };
    case "all": return { until: now };
  }
}

function whereRange(range: UsageRange, alias?: string): { clause: string; params: number[] } {
  const col = alias ? `${alias}.at` : "at";
  const conds: string[] = [];
  const params: number[] = [];
  if (range.since !== undefined) { conds.push(`${col} >= ?`); params.push(range.since); }
  if (range.until !== undefined) { conds.push(`${col} <= ?`); params.push(range.until); }
  return { clause: conds.length ? `WHERE ${conds.join(" AND ")}` : "", params };
}

function computeCacheRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  const denom = input + cacheRead + cacheWrite;
  return denom === 0 ? null : cacheRead / denom;
}

interface AggSqlRow {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
  cost: number | null;
  calls: number;
}

function aggCols(alias?: string): string {
  const p = alias ? `${alias}.` : "";
  return `COALESCE(SUM(${p}input), 0) AS input,
  COALESCE(SUM(${p}output), 0) AS output,
  COALESCE(SUM(${p}cache_read), 0) AS cache_read,
  COALESCE(SUM(${p}cache_write), 0) AS cache_write,
  COALESCE(SUM(${p}reasoning), 0) AS reasoning,
  SUM(${p}cost) AS cost,
  COUNT(*) AS calls`;
}

function aggOrder(alias?: string): string {
  const p = alias ? `${alias}.` : "";
  return `(SUM(${p}input) + SUM(${p}output) + SUM(${p}cache_read) + SUM(${p}cache_write)) DESC, COUNT(*) DESC`;
}

export function usageTotals(db: Database, range: UsageRange): UsageTotals {
  const { clause, params } = whereRange(range);
  const r = db.query(`SELECT ${aggCols()} FROM usage ${clause}`).get(...params) as AggSqlRow;
  return {
    input: r.input,
    output: r.output,
    cacheRead: r.cache_read,
    cacheWrite: r.cache_write,
    reasoning: r.reasoning,
    cost: r.cost,
    calls: r.calls,
    cacheRate: computeCacheRate(r.input, r.cache_read, r.cache_write),
  };
}

export function usageByModel(db: Database, range: UsageRange): UsageModelRow[] {
  const { clause, params } = whereRange(range);
  const rows = db
    .query(
      `SELECT provider, model, ${aggCols()}
       FROM usage ${clause}
       GROUP BY provider, model
       ORDER BY ${aggOrder()}, provider ASC, model ASC`,
    )
    .all(...params) as (AggSqlRow & { provider: string; model: string })[];
  return rows.map((r) => ({
    provider: r.provider,
    model: r.model,
    input: r.input,
    output: r.output,
    cacheRead: r.cache_read,
    cacheWrite: r.cache_write,
    reasoning: r.reasoning,
    cacheRate: computeCacheRate(r.input, r.cache_read, r.cache_write),
    cost: r.cost,
    calls: r.calls,
  }));
}

export function usageBySource(db: Database, range: UsageRange): UsageSourceRow[] {
  const { clause, params } = whereRange(range);
  const rows = db
    .query(
      `SELECT source, ${aggCols()}
       FROM usage ${clause}
       GROUP BY source
       ORDER BY ${aggOrder()}, source ASC`,
    )
    .all(...params) as (AggSqlRow & { source: UsageSource })[];

  const uWhere = whereRange(range, "u");
  const extraCond = uWhere.clause ? `${uWhere.clause} AND u.source IN ('cron', 'watch')` : "WHERE u.source IN ('cron', 'watch')";
  const breakdownRows = db
    .query(
      `SELECT u.source, u.cron_entry_id, c.name, c.body,
              ${aggCols("u")}
       FROM usage u
       LEFT JOIN cron_entries c ON c.id = u.cron_entry_id
       ${extraCond}
       GROUP BY u.source, u.cron_entry_id
       ORDER BY ${aggOrder("u")}, u.cron_entry_id ASC`,
    )
    .all(...uWhere.params) as (AggSqlRow & { source: "cron" | "watch"; cron_entry_id: string | null; name: string | null; body: string | null })[];

  const byEntrySource = new Map<UsageSource, UsageCronBreakdown[]>();
  for (const b of breakdownRows) {
    const list = byEntrySource.get(b.source) ?? [];
    list.push({
      cronEntryId: b.cron_entry_id,
      name: b.name,
      body: b.body,
      input: b.input,
      output: b.output,
      cacheRead: b.cache_read,
      cacheWrite: b.cache_write,
      reasoning: b.reasoning,
      cost: b.cost,
      calls: b.calls,
    });
    byEntrySource.set(b.source, list);
  }

  return rows.map((r) => {
    const entries = byEntrySource.get(r.source);
    return {
      source: r.source,
      input: r.input,
      output: r.output,
      cacheRead: r.cache_read,
      cacheWrite: r.cache_write,
      reasoning: r.reasoning,
      cost: r.cost,
      calls: r.calls,
      ...(entries ? { entries } : {}),
    };
  });
}

function localDayString(ms: number, fmt: Intl.DateTimeFormat): string {
  const parts = fmt.formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function enumerateLocalDays(startDay: string, endDay: string): string[] {
  const [sy, sm, sd] = startDay.split("-").map(Number) as [number, number, number];
  const [ey, em, ed] = endDay.split("-").map(Number) as [number, number, number];
  const cursor = new Date(Date.UTC(sy, sm - 1, sd));
  const endMs = Date.UTC(ey, em - 1, ed);
  const days: string[] = [];
  while (cursor.getTime() <= endMs) {
    const y = cursor.getUTCFullYear();
    const m = String(cursor.getUTCMonth() + 1).padStart(2, "0");
    const d = String(cursor.getUTCDate()).padStart(2, "0");
    days.push(`${y}-${m}-${d}`);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
}

interface RawDailyRow {
  at: number;
  provider: string;
  model: string;
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  reasoning: number;
  cost: number | null;
}

/**
 * Buckets usage by local calendar day in `timeZone`, filling empty days with zeros so charts have no gaps.
 */
export function usageDaily(
  db: Database,
  range: UsageRange,
  by: "provider" | "model",
  timeZone: string,
): UsageDailyBucket[] {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const { clause, params } = whereRange(range);
  const rows = db
    .query(`SELECT at, provider, model, input, output, cache_read, cache_write, reasoning, cost FROM usage ${clause} ORDER BY at ASC`)
    .all(...params) as RawDailyRow[];

  if (rows.length === 0 && range.since === undefined) return [];

  const startMs = range.since ?? rows[0]!.at;
  const endMs = range.until ?? rows[rows.length - 1]?.at ?? startMs;
  const startDay = localDayString(startMs, fmt);
  const endDay = localDayString(Math.max(startMs, endMs), fmt);

  const buckets = new Map<string, { bucket: UsageDailyBucket; seriesMap: Map<string, UsageDailySeries> }>();
  for (const date of enumerateLocalDays(startDay, endDay)) {
    const bucket: UsageDailyBucket = {
      date,
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: null,
      calls: 0,
      series: [],
    };
    buckets.set(date, { bucket, seriesMap: new Map() });
  }

  for (const r of rows) {
    const date = localDayString(r.at, fmt);
    let entry = buckets.get(date);
    if (!entry) {
      const bucket: UsageDailyBucket = {
        date,
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        cost: null,
        calls: 0,
        series: [],
      };
      entry = { bucket, seriesMap: new Map() };
      buckets.set(date, entry);
    }
    const { bucket, seriesMap } = entry;
    bucket.input += r.input;
    bucket.output += r.output;
    bucket.cacheRead += r.cache_read;
    bucket.cacheWrite += r.cache_write;
    bucket.reasoning += r.reasoning;
    if (r.cost !== null) bucket.cost = (bucket.cost ?? 0) + r.cost;
    bucket.calls += 1;

    const key = by === "provider" ? r.provider : `${r.provider}/${r.model}`;
    let s = seriesMap.get(key);
    if (!s) {
      s = {
        key,
        provider: r.provider,
        ...(by === "model" ? { model: r.model } : {}),
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        cost: null,
        calls: 0,
      };
      seriesMap.set(key, s);
      bucket.series.push(s);
    }
    s.input += r.input;
    s.output += r.output;
    s.cacheRead += r.cache_read;
    s.cacheWrite += r.cache_write;
    s.reasoning += r.reasoning;
    if (r.cost !== null) s.cost = (s.cost ?? 0) + r.cost;
    s.calls += 1;
  }

  return [...buckets.values()]
    .sort((a, b) => a.bucket.date.localeCompare(b.bucket.date))
    .map((e) => e.bucket);
}
