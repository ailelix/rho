import { describe, expect, test } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { RunStore, type SkippedStep } from "../../src/store/runs.ts";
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
});
