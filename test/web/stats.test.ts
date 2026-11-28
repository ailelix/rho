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
