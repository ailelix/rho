import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { WatchStore } from "../../../src/cron/watch/store.ts";
import { CronStore } from "../../../src/cron/store.ts";
import { openDb } from "../../../src/store/db.ts";

const TZ = "UTC";
const NOW = new Date("2026-12-01T09:00:00Z");

let db: ReturnType<typeof openDb>;
let watch: WatchStore;
let cron: CronStore;
beforeEach(() => {
  db = openDb(":memory:");
  watch = new WatchStore(db);
  cron = new CronStore(db);
});
afterEach(() => db.close());

const entry = () => cron.add({
  kind: "watch", body: "", criteria: "important mail", gate: { type: "script", script: "check.sh" },
  schedule: { kind: "cron", expr: "0 * * * *" }, place: "discord:dm-1", preGrants: [], paused: false,
  timeoutSeconds: 60, role: "smol", now: NOW, timeZone: TZ,
});

describe("seen items", () => {
  test("marks and reports only this entry's hashes", () => {
    const a = entry();
    const b = entry();
    watch.markSeen(a.id, ["h1", "h2"], NOW);
    expect([...watch.seen(a.id, ["h1", "h2", "h3"])].sort()).toEqual(["h1", "h2"]);
    expect(watch.seen(b.id, ["h1"]).size).toBe(0);
  });

  test("keeps only the latest 2000 hashes per entry", () => {
    const e = entry();
    const hashes = Array.from({ length: 2005 }, (_, i) => `h${i}`);
    watch.markSeen(e.id, hashes, NOW);
    // The first few were pushed out by the newest rows.
    expect(watch.seen(e.id, ["h0", "h4"]).size).toBe(0);
    expect(watch.seen(e.id, ["h5", "h2004"]).size).toBe(2);
  });

  test("a duplicate hash in one batch is stored once", () => {
    const e = entry();
    watch.markSeen(e.id, ["same", "same"], NOW);
    expect(db.query("SELECT COUNT(*) AS n FROM watch_seen WHERE entry_id = ?").get(e.id)).toEqual({ n: 1 });
  });
});

describe("state", () => {
  test("absent before a check; fields update independently", () => {
    const e = entry();
    expect(watch.state(e.id)).toBeUndefined();
    watch.setGate(e.id, false, "connection refused", NOW);
    expect(watch.state(e.id)).toMatchObject({ gateOk: false, gateError: "connection refused", lastCheckAt: NOW });
    watch.setGate(e.id, true, undefined, new Date(NOW.getTime() + 1000));
    expect(watch.state(e.id)).toMatchObject({ gateOk: true, lastCheckAt: new Date(NOW.getTime() + 1000) });
    expect(watch.state(e.id)!.gateError).toBeUndefined();
    watch.setNoticed(e.id, NOW);
    expect(watch.state(e.id)).toMatchObject({ gateOk: true, lastNoticeAt: NOW, lastCheckAt: new Date(NOW.getTime() + 1000) });
  });

  test("reset drops notice history and starts OK", () => {
    const e = entry();
    watch.setGate(e.id, false, "bad", NOW);
    watch.setNoticed(e.id, NOW);
    watch.reset(e.id, new Date(NOW.getTime() + 2000));
    expect(watch.state(e.id)).toEqual({ entryId: e.id, gateOk: true, lastCheckAt: new Date(NOW.getTime() + 2000) });
  });
});

describe("history", () => {
  test("stores results newest first and filters", () => {
    const e = entry();
    watch.addHistory([
      { entryId: e.id, at: NOW, item: "old", important: false, summary: "not important" },
      { entryId: e.id, at: new Date(NOW.getTime() + 1000), item: "new", important: true, summary: "urgent" },
    ]);
    expect(watch.history({ entryId: e.id }).map((r) => r.item)).toEqual(["new", "old"]);
    expect(watch.history({ importantOnly: true }).map((r) => r.item)).toEqual(["new"]);
    expect(watch.history({ since: new Date(NOW.getTime() + 500) }).map((r) => r.item)).toEqual(["new"]);
  });

  test("prune drops rows older than the cutoff for that entry only", () => {
    const a = entry();
    const b = entry();
    watch.addHistory([
      { entryId: a.id, at: new Date(NOW.getTime() - 40 * 86400_000), item: "stale", important: false, summary: "" },
      { entryId: a.id, at: NOW, item: "fresh", important: false, summary: "" },
      { entryId: b.id, at: new Date(NOW.getTime() - 40 * 86400_000), item: "b-stale", important: false, summary: "" },
    ]);
    watch.pruneHistory(a.id, new Date(NOW.getTime() - 30 * 86400_000));
    expect(watch.history({ entryId: a.id }).map((r) => r.item)).toEqual(["fresh"]);
    expect(watch.history({ entryId: b.id }).map((r) => r.item)).toEqual(["b-stale"]);
  });

  test("nightly prune drops old rows across every entry at once", () => {
    const a = entry();
    const b = entry();
    watch.addHistory([
      { entryId: a.id, at: new Date(NOW.getTime() - 40 * 86400_000), item: "a-stale", important: false, summary: "" },
      { entryId: a.id, at: NOW, item: "a-fresh", important: false, summary: "" },
      { entryId: b.id, at: new Date(NOW.getTime() - 40 * 86400_000), item: "b-stale", important: false, summary: "" },
    ]);
    expect(watch.pruneHistoryBefore(new Date(NOW.getTime() - 30 * 86400_000))).toBe(2);
    expect(watch.history()).toHaveLength(1);
    expect(watch.history()[0]!.item).toBe("a-fresh");
  });
});

describe("pending", () => {
  test("take returns oldest first, deletes them, and never crosses places", () => {
    watch.queuePending([
      { entryId: "e1", at: new Date(NOW.getTime() + 1000), text: "second" },
      { entryId: "e1", at: NOW, text: "first" },
    ], "discord:dm-1");
    watch.queuePending([{ entryId: "e1", at: NOW, text: "elsewhere" }], "discord:dm-2");
    expect(watch.takePending("discord:dm-1", NOW).map((r) => r.text)).toEqual(["first", "second"]);
    expect(watch.takePending("discord:dm-1", NOW)).toEqual([]);
    expect(watch.takePending("discord:dm-2", NOW).map((r) => r.text)).toEqual(["elsewhere"]);
  });

  test("rows older than 24 hours are dropped, not handed over", () => {
    watch.queuePending([
      { entryId: "e1", at: new Date(NOW.getTime() - 25 * 3600_000), text: "stale" },
      { entryId: "e1", at: new Date(NOW.getTime() - 3600_000), text: "fresh" },
    ], "discord:dm-1");
    expect(watch.takePending("discord:dm-1", NOW).map((r) => r.text)).toEqual(["fresh"]);
  });
});

test("deleting an entry deletes its watch rows", () => {
  const e = entry();
  watch.markSeen(e.id, ["h"], NOW);
  watch.setGate(e.id, true, undefined, NOW);
  watch.addHistory([{ entryId: e.id, at: NOW, item: "x", important: false, summary: "" }]);
  watch.queuePending([{ entryId: e.id, at: NOW, text: "x" }], "discord:dm-1");
  cron.remove(e.id);
  const count = (table: string) => (db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  expect(count("watch_seen")).toBe(0);
  expect(count("watch_state")).toBe(0);
  expect(count("watch_history")).toBe(0);
  expect(count("watch_pending")).toBe(0);
});
