import { afterEach, describe, expect, test } from "bun:test";
import { CronStore, SILENT_PLACE } from "../../src/cron/store.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import { recordUsage } from "../../src/store/usage.ts";
import type { WebConfig } from "../../src/config/load.ts";
import { WebServer } from "../../src/web/server.ts";
import { buildUsageReport, handleUsageApi, type UsageReport } from "../../src/web/stats.ts";

describe("web usage stats API", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
  });

  test("buildUsageReport returns totals, daily series, model breakdown, and source breakdown", () => {
    const db = openDb(":memory:");
    cleanups.push(() => db.close());
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
    const cron = new CronStore(db);
    const job = cron.add({
      kind: "task",
      body: "Check backups",
      schedule: { kind: "cron", expr: "0 9 * * *" },
      place: SILENT_PLACE,
      preGrants: [],
      paused: false,
      timeoutSeconds: 60,
      now: new Date(now - 3 * 86400_000),
      timeZone: "UTC",
    });

    recordUsage(db, {
      at: now - 3600_000,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      source: "attached",
      input: 1000,
      output: 200,
      cacheRead: 3000,
      cacheWrite: 0,
      reasoning: 0,
      cost: 0.05,
    });
    recordUsage(db, {
      at: now - 2 * 86400_000,
      provider: "openai",
      model: "gpt-4o",
      source: "cron",
      cronEntryId: job.id,
      input: 500,
      output: 100,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: null,
    });

    const report = buildUsageReport(db, { range: "7d", by: "model", timeZone: "UTC", now });
    expect("error" in report).toBe(false);
    if ("error" in report) return;

    expect(report.range).toBe("7d");
    expect(report.by).toBe("model");
    expect(report.totals.calls).toBe(2);
    expect(report.totals.input).toBe(1500);
    expect(report.byModel).toHaveLength(2);
    expect(report.daily.length).toBeGreaterThanOrEqual(7);
    const cronRow = report.bySource.find((s) => s.source === "cron");
    expect(cronRow?.entries?.[0]?.label).toBe("Check backups");
  });

  test("buildUsageReport labels named cron entries by name and deleted entries as (deleted entry)", () => {
    const db = openDb(":memory:");
    cleanups.push(() => db.close());
    const now = Date.UTC(2026, 10, 28, 12, 0, 0);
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
      now: new Date(now - 3600_000),
      timeZone: "UTC",
    });

    recordUsage(db, { at: now - 2000, provider: "p", model: "m", source: "cron", cronEntryId: entry.id, input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.1 });
    recordUsage(db, { at: now - 1000, provider: "p", model: "m", source: "cron", cronEntryId: "gone-id", input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.04 });

    const report = buildUsageReport(db, { range: "7d", by: "provider", timeZone: "UTC", now });
    expect("error" in report).toBe(false);
    if ("error" in report) return;
    const cronRow = report.bySource.find((s) => s.source === "cron")!;
    expect(cronRow.entries).toEqual([
      { cronEntryId: entry.id, label: "Disk check", input: 100, output: 50, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.1, calls: 1 },
      { cronEntryId: "gone-id", label: "(deleted entry)", input: 40, output: 20, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.04, calls: 1 },
    ]);
  });

  test("rejects invalid range or by parameter", () => {
    const db = openDb(":memory:");
    cleanups.push(() => db.close());
    expect("error" in buildUsageReport(db, { range: "90d" })).toBe(true);
    expect("error" in buildUsageReport(db, { by: "source" })).toBe(true);
  });

  test("serves GET /api/usage over WebServer", async () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const webCfg: WebConfig = {
      enabled: true,
      listen: "127.0.0.1:0",
      hostname: "127.0.0.1",
      port: 0,
      trustedProxies: [],
      trustedLan: [],
      hosts: [],
    };
    recordUsage(db, {
      at: Date.now() - 1000,
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      source: "attached",
      input: 200,
      output: 50,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      cost: 0.01,
    });

    const server = new WebServer({
      web: webCfg,
      sessions,
      onApi: async (ctx) => handleUsageApi(ctx, db, "UTC"),
    });
    server.start();
    cleanups.push(async () => {
      await server.stop();
      db.close();
    });

    const okRes = await fetch(`${server.url}/api/usage?range=24h&by=provider`);
    expect(okRes.status).toBe(200);
    const data = (await okRes.json()) as UsageReport;
    expect(data.totals.calls).toBe(1);
    expect(data.byModel[0]?.provider).toBe("anthropic");

    const badRes = await fetch(`${server.url}/api/usage?range=invalid`);
    expect(badRes.status).toBe(400);
  });
});

test("buildUsageReport expands watch triage per entry like cron", () => {
  const db = openDb(":memory:");
  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  const cron = new CronStore(db);
  const watch = cron.add({
    kind: "watch", name: "Bank mail", body: "", criteria: "bank mail", gate: { type: "script", script: "x.sh" },
    schedule: { kind: "cron", expr: "0 9 * * *" }, place: "discord:dm-1", preGrants: [], paused: false,
    timeoutSeconds: 60, now: new Date(now - 3600_000), timeZone: "UTC",
  });
  recordUsage(db, { at: now - 2000, provider: "p", model: "m", source: "watch", cronEntryId: watch.id, input: 30, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0 });
  const report = buildUsageReport(db, { range: "24h", by: "model", timeZone: "UTC", now });
  if ("error" in report) throw new Error(report.error);
  const row = report.bySource.find((s) => s.source === "watch")!;
  expect(row.entries).toEqual([{ cronEntryId: watch.id, label: "Bank mail", input: 30, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0, calls: 1 }]);
  db.close();
});
