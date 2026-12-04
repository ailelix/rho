import { describe, expect, test } from "bun:test";
import type { Usage } from "@earendil-works/pi-ai";
import { CronStore, SILENT_PLACE } from "../../src/cron/store.ts";
import { openDb } from "../../src/store/db.ts";
import {
  rangeFor,
  recordUsage,
  USAGE_SOURCES,
  usageByModel,
  usageBySource,
  usageCostFrom,
  usageDaily,
  usageTotals,
} from "../../src/store/usage.ts";

const makeUsage = (over: Partial<Usage> = {}): Usage => ({
  input: 100,
  output: 40,
  cacheRead: 20,
  cacheWrite: 10,
  totalTokens: 170,
  cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 },
  ...over,
});

describe("usage ledger writer", () => {
  test("round-trips a usage row with all fields", () => {
    const db = openDb(":memory:");
    const at = Date.UTC(2026, 10, 28, 12, 0, 0);
    recordUsage(db, {
      at,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      source: "attached",
      role: "default",
      sessionId: "sess-1",
      cronEntryId: null,
      input: 100,
      output: 40,
      cacheRead: 20,
      cacheWrite: 10,
      reasoning: 5,
      cost: 0.0033,
    });
    const row = db.query("SELECT * FROM usage").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      at,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      source: "attached",
      role: "default",
      session_id: "sess-1",
      cron_entry_id: null,
      input: 100,
      output: 40,
      cache_read: 20,
      cache_write: 10,
      reasoning: 5,
      cost: 0.0033,
    });
  });

  test("skips a zero-token row", () => {
    const db = openDb(":memory:");
    recordUsage(db, {
      at: 1000,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      source: "attached",
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: null,
    });
    expect(db.query("SELECT COUNT(*) AS n FROM usage").get()).toEqual({ n: 0 });
  });

  test("usageCostFrom keeps cost null when total is 0 and model has no price", () => {
    const zero = makeUsage({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
    expect(usageCostFrom(zero, undefined)).toBeNull();
    expect(usageCostFrom(zero, { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })).toBeNull();
    expect(usageCostFrom(zero, { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } })).toBe(0);
    expect(usageCostFrom(makeUsage(), undefined)).toBe(0.0033);
    expect(
      usageCostFrom(
        makeUsage({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: true } }),
        undefined,
      ),
    ).toBe(0);
  });

  test("a write error does not throw and logs at most once per minute", () => {
    const db = openDb(":memory:");
    db.close();
    const warns: string[] = [];
    const logger = { debug() {}, info() {}, warn(m: string) { warns.push(m); }, error() {}, setLevel() {} };
    let now = 100_000;
    const opts = { logger, now: () => now };
    expect(() =>
      recordUsage(db, { at: now, provider: "p", model: "m", source: "attached", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null }, opts),
    ).not.toThrow();
    expect(() =>
      recordUsage(db, { at: now + 1000, provider: "p", model: "m", source: "attached", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null }, opts),
    ).not.toThrow();
    expect(warns).toHaveLength(1);
    now += 60_000;
    recordUsage(db, { at: now, provider: "p", model: "m", source: "attached", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null }, opts);
    expect(warns).toHaveLength(2);
  });

  test("USAGE_SOURCES lists all 13 sources", () => {
    expect(USAGE_SOURCES).toEqual([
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
    ]);
  });
});

describe("usage queries", () => {
  test("rangeFor computes 24h, 7d, 30d, and all presets", () => {
    const now = Date.UTC(2026, 10, 28, 15, 0, 0);
    expect(rangeFor("24h", now)).toEqual({ since: now - 24 * 60 * 60_000, until: now });
    expect(rangeFor("7d", now)).toEqual({ since: now - 7 * 24 * 60 * 60_000, until: now });
    expect(rangeFor("30d", now)).toEqual({ since: now - 30 * 24 * 60 * 60_000, until: now });
    expect(rangeFor("all", now)).toEqual({ until: now });
  });

  test("usageTotals aggregates tokens, cost nulls, calls, and cache rate", () => {
    const db = openDb(":memory:");
    // Empty range: 0 calls, null cost, null cache rate.
    expect(usageTotals(db, {})).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: null,
      calls: 0,
      cacheRate: null,
    });

    // Only unpriced rows: cost stays null.
    recordUsage(db, { at: 1000, provider: "relay", model: "m1", source: "attached", input: 0, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 10, cost: null });
    expect(usageTotals(db, {})).toEqual({
      input: 0,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 10,
      cost: null,
      calls: 1,
      cacheRate: null,
    });

    // Mix priced and unpriced rows within range, plus an out-of-range row.
    recordUsage(db, { at: 2000, provider: "anthropic", model: "claude", source: "attached", input: 100, output: 50, cacheRead: 250, cacheWrite: 50, reasoning: 0, cost: 0.25 });
    recordUsage(db, { at: 9000, provider: "anthropic", model: "claude", source: "attached", input: 999, output: 999, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 9.99 });

    const res = usageTotals(db, { since: 1000, until: 5000 });
    expect(res.input).toBe(100);
    expect(res.output).toBe(100);
    expect(res.cacheRead).toBe(250);
    expect(res.cacheWrite).toBe(50);
    expect(res.reasoning).toBe(10);
    expect(res.cost).toBeCloseTo(0.25);
    expect(res.calls).toBe(2);
    // cache_rate = 250 / (100 + 250 + 50) = 250 / 400 = 0.625
    expect(res.cacheRate).toBeCloseTo(0.625);
  });

  test("usageDaily buckets by local day in configured timezone, fills gaps, and handles DST", () => {
    const db = openDb(":memory:");
    const tz = "America/New_York";
    // 2026-11-01 is fall-back DST in America/New_York (EDT UTC-4 -> EST UTC-5 at 02:00 local = 06:00Z).
    // 2026-11-01T04:30Z = 00:30 EDT on 2026-11-01.
    // 2026-11-02T04:30Z = 23:30 EST on 2026-11-01 (still Nov 1 in NY!).
    // 2026-11-02T05:30Z = 00:30 EST on 2026-11-02.
    // 2026-11-04T15:00Z = 10:00 EST on 2026-11-04 (Nov 3 has 0 calls -> gap filled with zeros).
    recordUsage(db, { at: Date.UTC(2026, 10, 1, 4, 30), provider: "anthropic", model: "sonnet", source: "attached", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.1 });
    recordUsage(db, { at: Date.UTC(2026, 10, 2, 4, 30), provider: "openai", model: "gpt-4o", source: "attached", input: 20, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null });
    recordUsage(db, { at: Date.UTC(2026, 10, 2, 5, 30), provider: "anthropic", model: "sonnet", source: "attached", input: 30, output: 15, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.2 });
    recordUsage(db, { at: Date.UTC(2026, 10, 4, 15, 0), provider: "anthropic", model: "haiku", source: "title", input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.05 });

    const range = { since: Date.UTC(2026, 10, 1, 4, 0), until: Date.UTC(2026, 10, 4, 16, 0) };
    const byProvider = usageDaily(db, range, "provider", tz);
    expect(byProvider.map((d) => d.date)).toEqual(["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"]);

    expect(byProvider[0]).toMatchObject({ date: "2026-11-01", input: 30, output: 15, calls: 2 });
    expect(byProvider[0]!.cost).toBeCloseTo(0.1);
    expect(byProvider[0]!.series).toEqual([
      { key: "anthropic", provider: "anthropic", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.1, calls: 1 },
      { key: "openai", provider: "openai", input: 20, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null, calls: 1 },
    ]);

    expect(byProvider[1]).toMatchObject({ date: "2026-11-02", input: 30, output: 15, calls: 1 });
    expect(byProvider[2]).toEqual({
      date: "2026-11-03",
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: null,
      calls: 0,
      series: [],
    });
    expect(byProvider[3]).toMatchObject({ date: "2026-11-04", input: 40, output: 20, calls: 1 });

    const byModel = usageDaily(db, range, "model", tz);
    expect(byModel[0]!.series.map((s) => s.key)).toEqual(["anthropic/sonnet", "openai/gpt-4o"]);
    expect(byModel[3]!.series[0]).toMatchObject({ key: "anthropic/haiku", provider: "anthropic", model: "haiku", calls: 1 });
  });

  test("usageByModel groups by provider and model with cache rate and null cost handling", () => {
    const db = openDb(":memory:");
    recordUsage(db, { at: 1000, provider: "anthropic", model: "sonnet", source: "attached", input: 100, output: 20, cacheRead: 300, cacheWrite: 100, reasoning: 0, cost: 0.5 });
    recordUsage(db, { at: 2000, provider: "anthropic", model: "sonnet", source: "subagent", input: 50, output: 10, cacheRead: 50, cacheWrite: 0, reasoning: 5, cost: 0.25 });
    recordUsage(db, { at: 3000, provider: "relay", model: "sonnet", source: "attached", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null });

    const rows = usageByModel(db, {});
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      provider: "anthropic",
      model: "sonnet",
      input: 150,
      output: 30,
      cacheRead: 350,
      cacheWrite: 100,
      reasoning: 5,
      calls: 2,
    });
    expect(rows[0]!.cost).toBeCloseTo(0.75);
    // 350 / (150 + 350 + 100) = 350 / 600
    expect(rows[0]!.cacheRate).toBeCloseTo(350 / 600);

    expect(rows[1]).toEqual({
      provider: "relay",
      model: "sonnet",
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cacheRate: 0,
      cost: null,
      calls: 1,
    });
  });

  test("usageBySource aggregates sources and expands only cron into its entries, with a deleted fallback", () => {
    const db = openDb(":memory:");
    const cron = new CronStore(db);
    const entry = cron.add({
      kind: "task",
      name: "Disk check",
      body: "Check disk usage",
      schedule: { kind: "cron", expr: "0 9 * * *" },
      place: "discord:dm-1",
      preGrants: [],
      paused: false,
      timeoutSeconds: 60,
      now: new Date(1000),
      timeZone: "UTC",
    });
    const upkeep = cron.add({
      kind: "task",
      body: "Nightly memory upkeep",
      schedule: { kind: "cron", expr: "0 3 * * *" },
      place: SILENT_PLACE,
      preGrants: [],
      paused: false,
      timeoutSeconds: 60,
      upkeep: true,
      role: "memory",
      now: new Date(1000),
      timeZone: "UTC",
    });

    recordUsage(db, { at: 2000, provider: "p", model: "m", source: "attached", input: 10, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.01 });
    recordUsage(db, { at: 2100, provider: "p", model: "m", source: "cron", cronEntryId: entry.id, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.1 });
    recordUsage(db, { at: 2200, provider: "p", model: "m", source: "cron", cronEntryId: "gone-id", input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.04 });
    recordUsage(db, { at: 2300, provider: "p", model: "m", source: "upkeep", cronEntryId: upkeep.id, input: 200, output: 80, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.2 });

    const bySource = usageBySource(db, {});
    const attachedRow = bySource.find((r) => r.source === "attached");
    expect(attachedRow).toMatchObject({ source: "attached", input: 10, output: 5, calls: 1 });
    expect(attachedRow!.entries).toBeUndefined();

    const cronRow = bySource.find((r) => r.source === "cron")!;
    expect(cronRow).toMatchObject({ source: "cron", input: 140, output: 70, calls: 2 });
    expect(cronRow.entries).toEqual([
      { cronEntryId: entry.id, name: "Disk check", body: "Check disk usage", input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.1, calls: 1 },
      { cronEntryId: "gone-id", name: null, body: null, input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.04, calls: 1 },
    ]);

    const upkeepRow = bySource.find((r) => r.source === "upkeep")!;
    // Upkeep is one entry; a breakdown would only repeat its row.
    expect(upkeepRow).toMatchObject({ source: "upkeep", input: 200, output: 80, calls: 1 });
    expect(upkeepRow.entries).toBeUndefined();
  });

  test("usageByModel and usageBySource order by summed tokens rather than a single row", () => {
    const db = openDb(":memory:");
    // Two small calls (60 + 60 = 120) must rank above one 100-token call.
    recordUsage(db, { at: 1000, provider: "p", model: "two-calls", source: "attached", input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null });
    recordUsage(db, { at: 2000, provider: "p", model: "two-calls", source: "attached", input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null });
    recordUsage(db, { at: 3000, provider: "p", model: "one-call", source: "detached", input: 70, output: 30, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: null });

    expect(usageByModel(db, {}).map((r) => r.model)).toEqual(["two-calls", "one-call"]);
    expect(usageBySource(db, {}).map((r) => r.source)).toEqual(["attached", "detached"]);
  });
});
