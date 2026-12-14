import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../../src/store/db.ts";
import { ERROR_PIN_DAYS, RunStore, type SkippedStep } from "../../src/store/runs.ts";
import { recordUsage } from "../../src/store/usage.ts";

const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);

function setup() {
  const db = openDb(":memory:");
  const runs = new RunStore(db, { now: () => NOW });
  return { db, runs };
}

describe("RunStore", () => {
  test("starts running, finishes with turns, reply head and skipped steps, and lists newest first", () => {
    const { db, runs } = setup();
    runs.start({ id: "r1", kind: "chat", trigger: "message", sessionId: "s1", place: "discord:dm", startedAt: NOW - 2000 });
    runs.start({ id: "r2", kind: "cron", trigger: "cron", place: "discord:dm", cronEntryId: "e1", startedAt: NOW - 1000 });
    const skipped: SkippedStep[] = [{ tool: "bash", detail: "rm -rf build" }];
    runs.finish("r1", { status: "done", turns: 3, replyHead: "hello there", skipped });

    expect(runs.get("r1")).toMatchObject({
      kind: "chat",
      sessionId: "s1",
      place: "discord:dm",
      status: "done",
      turns: 3,
      replyHead: "hello there",
      skipped,
      skippedDismissed: false,
    });
    expect(runs.running().map((r) => r.id)).toEqual(["r2"]);

    const all = runs.list();
    expect(all.map((r) => r.id)).toEqual(["r2", "r1"]);
    expect(all.find((r) => r.id === "r1")!.skippedCount).toBe(1);
    expect(runs.list({ kinds: ["cron"] }).map((r) => r.id)).toEqual(["r2"]);
    expect(runs.list({ entryId: "e1" }).map((r) => r.id)).toEqual(["r2"]);
    expect(runs.list({ place: "discord:other" })).toEqual([]);
    expect(runs.list({ before: NOW - 1500 }).map((r) => r.id)).toEqual(["r1"]);
    expect(runs.list({ limit: 1 }).map((r) => r.id)).toEqual(["r2"]);
    db.close();
  });

  test("sums tokens and cost from usage rows that carry its run id", () => {
    const { db, runs } = setup();
    runs.start({ id: "r1", kind: "chat", trigger: "message", startedAt: NOW });
    recordUsage(db, { at: NOW, provider: "p", model: "m", source: "attached", runId: "r1", input: 100, output: 20, cacheRead: 5, cacheWrite: 0, reasoning: 1, cost: 0.02 });
    recordUsage(db, { at: NOW, provider: "p", model: "m", source: "approval", runId: "r1", input: 30, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 0.01 });
    // A row with no run id, or another run's, is not part of this record.
    recordUsage(db, { at: NOW, provider: "p", model: "m", source: "attached", input: 9, output: 9, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 1 });
    recordUsage(db, { at: NOW, provider: "p", model: "m", source: "attached", runId: "r2", input: 9, output: 9, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: 1 });

    const [row] = runs.list();
    expect(row).toMatchObject({ id: "r1", tokens: 166, cost: 0.03, calls: 2 });
    db.close();
  });

  test("startup marks leftover running rows interrupted", () => {
    const { db, runs } = setup();
    runs.start({ id: "r1", kind: "chat", trigger: "message", startedAt: NOW - 5000 });
    expect(runs.markInterrupted(NOW)).toBe(1);
    expect(runs.get("r1")).toMatchObject({ status: "interrupted", endedAt: NOW });
    db.close();
  });

  test("recent skipped runs are pinned until dismissed; prune removes old runs", () => {
    const { db, runs } = setup();
    runs.start({ id: "r1", kind: "chat", trigger: "message", startedAt: NOW - 1000 });
    runs.finish("r1", { status: "done", skipped: [{ tool: "bash", detail: "x" }] });
    runs.start({ id: "r2", kind: "chat", trigger: "message", startedAt: NOW - 2000 });
    runs.finish("r2", { status: "done", skipped: [{ tool: "write", detail: "y" }] });
    runs.start({ id: "old", kind: "chat", trigger: "message", startedAt: NOW - 10 * 86400_000 });
    runs.finish("old", { status: "done", skipped: [{ tool: "bash", detail: "z" }] });

    expect(runs.recentlySkipped(NOW - 7 * 86400_000).map((r) => r.id)).toEqual(["r1", "r2"]);
    expect(runs.dismissSkipped("r1")).toBe(true);
    expect(runs.recentlySkipped(NOW - 7 * 86400_000).map((r) => r.id)).toEqual(["r2"]);
    expect(runs.dismissSkipped("missing")).toBe(false);

    expect(runs.pruneBefore(NOW - 86400_000)).toBe(1);
    expect(runs.get("old")).toBeUndefined();
    db.close();
  });

  test("notifies a listener on start and finish", () => {
    const db = openDb(":memory:");
    const seen: string[] = [];
    const runs = new RunStore(db, { now: () => NOW, onChange: (r) => seen.push(`${r.id}:${r.status}`) });
    runs.start({ id: "r1", kind: "chat", trigger: "message" });
    runs.finish("r1", { status: "done" });
    expect(seen).toEqual(["r1:running", "r1:done"]);
    db.close();
  });

  test("failed background runs are errors; failed chat runs are not", () => {
    const { db, runs } = setup();
    runs.start({ id: "c1", kind: "chat", trigger: "message", startedAt: NOW - 2000 });
    runs.finish("c1", { status: "failed", replyHead: "provider error" });
    runs.start({ id: "k1", kind: "cron", trigger: "daily", cronEntryId: "e1", startedAt: NOW - 1000 });
    runs.finish("k1", { status: "failed", replyHead: "timed out" });

    const errs = runs.recentErrors(NOW - ERROR_PIN_DAYS * 86400_000);
    expect(errs.map((r) => ({ id: r.id, replyHead: r.replyHead }))).toEqual([
      { id: "k1", replyHead: "timed out" },
    ]);
    db.close();
  });

  test("an interrupted run counts only once marked not resumed", () => {
    const { db, runs } = setup();
    runs.start({ id: "c1", kind: "chat", trigger: "message", sessionId: "s1", startedAt: NOW - 1000 });
    runs.markInterrupted(NOW);
    expect(runs.recentErrors(NOW - ERROR_PIN_DAYS * 86400_000)).toEqual([]);

    expect(runs.markNotResumed({ sessionId: "s1" }, "was interrupted twice and was not resumed")).toBe(true);
    const errs = runs.recentErrors(NOW - ERROR_PIN_DAYS * 86400_000);
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatchObject({
      id: "c1",
      status: "interrupted",
      notResumed: true,
      replyHead: "was interrupted twice and was not resumed",
    });
    db.close();
  });

  test("markNotResumed picks the newest unmarked interrupted row", () => {
    const { db, runs } = setup();
    runs.start({ id: "r-old", kind: "chat", trigger: "message", sessionId: "s1", startedAt: NOW - 3000 });
    runs.start({ id: "r-new", kind: "chat", trigger: "message", sessionId: "s1", startedAt: NOW - 1000 });
    runs.markInterrupted(NOW);

    expect(runs.markNotResumed({ sessionId: "s1" }, "first")).toBe(true);
    expect(runs.get("r-new")).toMatchObject({ notResumed: true, replyHead: "first" });
    expect(runs.get("r-old")).toMatchObject({ notResumed: false, replyHead: null });

    expect(runs.markNotResumed({ sessionId: "s1" }, "second")).toBe(true);
    expect(runs.get("r-old")).toMatchObject({ notResumed: true, replyHead: "second" });

    expect(runs.markNotResumed({ sessionId: "s1" }, "third")).toBe(false);
    db.close();
  });

  test("markNotResumed by cron entry", () => {
    const { db, runs } = setup();
    runs.start({ id: "k1", kind: "cron", trigger: "cron", cronEntryId: "e1", startedAt: NOW - 2000 });
    runs.start({ id: "k2", kind: "cron", trigger: "cron", cronEntryId: "e2", startedAt: NOW - 1000 });
    runs.markInterrupted(NOW);

    expect(runs.markNotResumed({ cronEntryId: "e1" }, "interrupted twice; not resumed")).toBe(true);
    expect(runs.get("k1")).toMatchObject({ notResumed: true, replyHead: "interrupted twice; not resumed" });
    expect(runs.get("k2")).toMatchObject({ notResumed: false });
    db.close();
  });

  test("dismissed errors and old errors drop out", () => {
    const { db, runs } = setup();
    runs.start({ id: "k1", kind: "cron", trigger: "cron", startedAt: NOW - 1000 });
    runs.finish("k1", { status: "failed", replyHead: "boom" });
    runs.start({ id: "old", kind: "cron", trigger: "cron", startedAt: NOW - 8 * 86400_000 });
    runs.finish("old", { status: "failed", replyHead: "old boom" });

    const since = NOW - ERROR_PIN_DAYS * 86400_000;
    expect(runs.recentErrors(since).map((r) => r.id)).toEqual(["k1"]);
    expect(runs.dismissError("k1")).toBe(true);
    expect(runs.dismissError("missing")).toBe(false);
    expect(runs.recentErrors(since)).toEqual([]);
    db.close();
  });

  test("dismissing the shown errors leaves any error the owner has not seen", () => {
    const { db, runs } = setup();
    runs.start({ id: "e1", kind: "cron", trigger: "cron", startedAt: NOW - 3000 });
    runs.finish("e1", { status: "failed", replyHead: "err 1" });
    runs.start({ id: "e2", kind: "job", trigger: "job", startedAt: NOW - 2000 });
    runs.finish("e2", { status: "failed", replyHead: "err 2" });
    runs.start({ id: "e3", kind: "watch", trigger: "watch", startedAt: NOW - 4000 });
    runs.finish("e3", { status: "failed", replyHead: "err 3 (failed after the page was drawn)" });
    runs.start({ id: "ok", kind: "job", trigger: "job", startedAt: NOW - 1000 });
    runs.finish("ok", { status: "done" });

    const since = NOW - ERROR_PIN_DAYS * 86400_000;
    expect(runs.dismissErrors(["e1", "e2", "ok", "missing"])).toBe(2);
    expect(runs.recentErrors(since).map((r) => r.id)).toEqual(["e3"]);
    expect(runs.get("ok")?.errorDismissed).toBe(false);
    db.close();
  });

  test("migrated databases default both flags to 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-runs-mig-"));
    const dbPath = join(dir, "rho.db");
    try {
      const db1 = openDb(dbPath);
      db1.run("ALTER TABLE runs DROP COLUMN error_dismissed");
      db1.run("ALTER TABLE runs DROP COLUMN not_resumed");
      db1.run("PRAGMA user_version = 50");
      db1.query(
        "INSERT INTO runs(id, kind, trigger, started_at, status) VALUES('legacy', 'cron', 'cron', ?, 'interrupted')",
      ).run(NOW - 1000);
      db1.close();

      const db2 = openDb(dbPath);
      const runs = new RunStore(db2, { now: () => NOW });
      expect(runs.get("legacy")).toMatchObject({
        id: "legacy",
        errorDismissed: false,
        notResumed: false,
      });
      expect(runs.recentErrors(NOW - ERROR_PIN_DAYS * 86400_000)).toEqual([]);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
