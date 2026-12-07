import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { runWebhookWatchCheck } from "../../../src/cron/watch/check.ts";
import { WatchStore } from "../../../src/cron/watch/store.ts";
import { CronStore, type CronEntry } from "../../../src/cron/store.ts";
import { ITEM_MAX_BYTES } from "../../../src/cron/watch/triage.ts";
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

const entry = (over: Partial<Omit<CronEntry, "id" | "createdAt" | "nextAt">> = {}) =>
  cron.add({
    kind: "watch",
    body: "",
    criteria: "important webhook event",
    name: "Deploy",
    schedule: { kind: "webhook" },
    place: "discord:dm-1",
    preGrants: [],
    paused: false,
    timeoutSeconds: 60,
    role: "smol",
    now: NOW,
    timeZone: TZ,
    ...over,
  });

describe("runWebhookWatchCheck", () => {
  test("webhook watch triages the payload as one item and cuts oversized items", async () => {
    const e = entry();
    const seenItems: string[][] = [];
    const huge = "a".repeat(ITEM_MAX_BYTES + 500);
    const outcome = await runWebhookWatchCheck({
      store: watch,
      entry: e,
      now: NOW,
      payload: huge,
      triggerId: "trig-1",
      triage: async (_e, items) => {
        seenItems.push([...items]);
        return [{ item: items[0]!, important: true, summary: "big deploy" }];
      },
    });
    expect(seenItems).toHaveLength(1);
    expect(seenItems[0]!).toHaveLength(1);
    expect(Buffer.byteLength(seenItems[0]![0]!, "utf8")).toBeLessThanOrEqual(ITEM_MAX_BYTES);
    expect(outcome).toEqual({
      status: "done",
      output: "🔔 Watch Deploy:\n- big deploy",
      notices: ["🔔 Watch Deploy:\n- big deploy"],
    });
    expect(watch.history({ entryId: e.id })).toHaveLength(1);
    expect(watch.takePending("discord:dm-1", NOW).map((r) => Buffer.byteLength(r.text, "utf8"))).toEqual([ITEM_MAX_BYTES]);
    expect(watch.state(e.id)?.gateOk).toBeUndefined();
  });

  test("dedup on: same payload within 10 min skipped, after 11 min triaged", async () => {
    const e = entry();
    let calls = 0;
    const triage = async (_e: CronEntry, items: readonly string[]) => {
      calls++;
      return [{ item: items[0]!, important: false, summary: "noise" }];
    };

    const first = await runWebhookWatchCheck({
      store: watch, entry: e, now: NOW, payload: '{"id":1}', triggerId: "t1", triage,
    });
    expect(first.skipped).toBeUndefined();
    expect(first).toEqual({ status: "done", output: "1 new, none important", notices: [] });
    expect(calls).toBe(1);

    const dup = await runWebhookWatchCheck({
      store: watch, entry: e, now: new Date(NOW.getTime() + 5 * 60_000), payload: '{"id":1}', triggerId: "t2", triage,
    });
    expect(dup.skipped).toBeTruthy();
    expect(dup.notices).toEqual([]);
    expect(calls).toBe(1);

    const later = await runWebhookWatchCheck({
      store: watch, entry: e, now: new Date(NOW.getTime() + 11 * 60_000), payload: '{"id":1}', triggerId: "t3", triage,
    });
    expect(later.skipped).toBeUndefined();
    expect(calls).toBe(2);
  });

  test("dedup off: both triaged and watch_seen untouched", async () => {
    const e = entry({ dedup: false });
    let calls = 0;
    const triage = async (_e: CronEntry, items: readonly string[]) => {
      calls++;
      return [{ item: items[0]!, important: true, summary: `motion ${calls}` }];
    };

    const r1 = await runWebhookWatchCheck({
      store: watch, entry: e, now: NOW, payload: "motion", triggerId: "t1", triage,
    });
    const r2 = await runWebhookWatchCheck({
      store: watch, entry: e, now: new Date(NOW.getTime() + 1000), payload: "motion", triggerId: "t2", triage,
    });
    expect(r1.skipped).toBeUndefined();
    expect(r2.skipped).toBeUndefined();
    expect(calls).toBe(2);
    expect(db.query("SELECT COUNT(*) AS n FROM watch_seen WHERE entry_id = ?").get(e.id)).toEqual({ n: 0 });
  });

  test("triage failure: failed plus one notice", async () => {
    const e = entry();
    const outcome = await runWebhookWatchCheck({
      store: watch,
      entry: e,
      now: NOW,
      payload: "boom",
      triggerId: "t1",
      triage: async () => { throw new Error("model offline"); },
    });
    expect(outcome).toEqual({
      status: "failed",
      output: "model offline",
      notices: ["⚠️ Watch Deploy: could not judge a webhook event: model offline"],
    });
    expect(db.query("SELECT COUNT(*) AS n FROM watch_seen WHERE entry_id = ?").get(e.id)).toEqual({ n: 0 });
  });
});
