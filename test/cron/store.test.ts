import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CronStore, entryName, type CronEntry } from "../../src/cron/store.ts";
import { openDb } from "../../src/store/db.ts";

let dir: string;
let db: ReturnType<typeof openDb>;
let store: CronStore;
const NOW = new Date("2026-11-20T08:00:00Z");
const TZ = "UTC";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-cron-"));
  db = openDb(join(dir, "rho.db"));
  store = new CronStore(db);
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const entry = (over: Partial<Omit<CronEntry, "id" | "createdAt" | "nextAt">> = {}) =>
  store.add({
    kind: "task", body: "summarise the repo", schedule: { kind: "cron", expr: "0 9 * * *" },
    place: "discord:dm-1", preGrants: [], paused: false, timeoutSeconds: 300, now: NOW, timeZone: TZ,
    ...over,
  });

describe("entries", () => {
  test("add/list/get round-trip, and nextAt is computed from the schedule", () => {
    const e = entry();
    expect(store.list()).toHaveLength(1);
    expect(store.get(e.id)?.body).toBe("summarise the repo");
    expect(e.nextAt?.toISOString()).toBe("2026-11-20T09:00:00.000Z");
    expect(e.createdAt.getTime()).toBe(NOW.getTime());
  });

  test("a name round-trips, trimmed; an entry without one has no name", () => {
    const named = entry({ name: " Repo summary " });
    expect(store.get(named.id)?.name).toBe("Repo summary");
    store.update(named.id, { name: "Daily repo" });
    expect(store.get(named.id)?.name).toBe("Daily repo");
    expect(store.get(entry().id)?.name).toBeUndefined();
  });

  test("update changes only what it is given", () => {
    const e = entry();
    store.update(e.id, { paused: true });
    expect(store.get(e.id)?.paused).toBe(true);
    expect(store.get(e.id)?.body).toBe("summarise the repo");
  });

  test("remove deletes the entry and leaves its triggers", () => {
    const e = entry();
    store.claim(e, e.nextAt!, NOW, TZ);
    store.remove(e.id);
    expect(store.get(e.id)).toBeUndefined();
    expect(store.history({ entryId: e.id })).toHaveLength(1);
  });

  test("a one-off entry has no next at after it fires", () => {
    const e = entry({ schedule: { kind: "once", at: new Date("2026-11-20T08:30:00Z") } });
    expect(e.nextAt?.toISOString()).toBe("2026-11-20T08:30:00.000Z");
    store.claim(e, e.nextAt!, new Date("2026-11-20T08:30:00Z"), TZ);
    expect(store.get(e.id)?.nextAt).toBeUndefined();
  });
});

describe("due", () => {
  test("only unpaused entries at or before now", () => {
    const soon = entry({ body: "soon" });
    store.update(soon.id, { nextAt: new Date("2026-11-20T08:00:00Z") });
    const paused = entry({ body: "paused", paused: true });
    store.update(paused.id, { nextAt: new Date("2026-11-20T08:00:00Z") });
    const later = entry({ body: "later" });
    store.update(later.id, { nextAt: new Date("2026-11-20T09:00:00Z") });
    const due = store.due(NOW);
    expect(due.map((e) => e.body)).toEqual(["soon"]);
  });
});

describe("claim", () => {
  test("advances a repeating entry and does not touch paused", () => {
    const e = entry();
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    expect(t.status).toBe("claimed");
    const after = store.get(e.id)!;
    expect(after.nextAt?.toISOString()).toBe("2026-11-21T09:00:00.000Z");
    expect(after.paused).toBe(false);
  });

  test("claiming twice for the same time yields one trigger: the second tick sees nothing due", () => {
    const e = entry();
    store.claim(e, e.nextAt!, NOW, TZ);
    expect(store.due(NOW)).toEqual([]);
    expect(store.history()).toHaveLength(1);
  });

  test("a conflict during the advance leaves neither the trigger nor the advance", () => {
    const e = entry();
    // A trigger row already holding the id claim() will generate would collide; force one by pre-inserting a
    // row and making the id deterministic for this test.
    const original = crypto.randomUUID;
    (crypto as unknown as { randomUUID: () => string }).randomUUID = () => "fixed-id";
    try {
      db.query("INSERT INTO cron_triggers(id, entry_id, at, status) VALUES('fixed-id', ?, 0, 'done')").run(e.id);
      expect(() => store.claim(e, e.nextAt!, NOW, TZ)).toThrow();
    } finally {
      (crypto as unknown as { randomUUID: () => string }).randomUUID = original;
    }
    expect(store.history()).toHaveLength(1);                       // only the pre-inserted row
    expect(store.get(e.id)?.nextAt?.toISOString()).toBe("2026-11-20T09:00:00.000Z");
  });
});

describe("triggers", () => {
  test("finish records status, output and message ids", () => {
    const e = entry();
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "done", output: "everything is fine", messageIds: ["m1", "m2"] });
    const [got] = store.history();
    expect(got).toMatchObject({ status: "done", output: "everything is fine", messageIds: ["m1", "m2"] });
  });

  test("history filters by entry and since, newest first", () => {
    const a = entry({ body: "a" });
    const b = entry({ body: "b" });
    const t1 = store.claim(a, a.nextAt!, NOW, TZ);
    store.finish(t1.id, { status: "done", output: "first" });
    const t2 = store.claim(b, b.nextAt!, NOW, TZ);
    store.finish(t2.id, { status: "done", output: "second" });
    expect(store.history().map((t) => t.output)).toEqual(["second", "first"]);
    expect(store.history({ entryId: a.id }).map((t) => t.output)).toEqual(["first"]);
    // Both triggers share an `at`, so "since" that instant keeps both; a later one keeps neither.
    expect(store.history({ since: new Date(t2.at.getTime()) })).toHaveLength(2);
    expect(store.history({ since: new Date(t2.at.getTime() + 1) })).toHaveLength(0);
    expect(store.history({ limit: 1 }).map((t) => t.output)).toEqual(["second"]);
  });

  test("recover marks claimed and running triggers interrupted, and says how many", () => {
    const e = entry();
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "running" });
    expect(store.recover()).toBe(1);
    expect(store.history()[0]!.status).toBe("interrupted");
    expect(store.recover()).toBe(0);
  });

  test("byMessageId finds the trigger that posted a message", () => {
    const e = entry();
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "done", output: "x", messageIds: ["111", "222"] });
    expect(store.byMessageId("222")?.id).toBe(t.id);
    expect(store.byMessageId("333")).toBeUndefined();
  });
});

describe("entryName", () => {
  test("the name when there is one", () => {
    expect(entryName({ name: "Morning digest", body: "a long prompt" })).toBe("Morning digest");
  });
  test("else the body's first non-empty line, cut to 40 characters", () => {
    expect(entryName({ body: "\n  check backups  \nthen report" })).toBe("check backups");
    const long = "x".repeat(60);
    expect(entryName({ body: long })).toBe(`${"x".repeat(39)}…`);
  });
});

describe("watch entries", () => {
  test("gate and criteria round-trip; kind watch is kept", () => {
    const e = entry({
      kind: "watch",
      body: "",
      criteria: "anything from the bank",
      gate: { type: "mcp", server: "mail", tool: "search", args: { q: "bank" } },
      role: "smol",
    });
    const got = store.get(e.id)!;
    expect(got.kind).toBe("watch");
    expect(got.criteria).toBe("anything from the bank");
    expect(got.gate).toEqual({ type: "mcp", server: "mail", tool: "search", args: { q: "bank" } });
    expect(got.role).toBe("smol");
  });

  test("a script gate round-trips and update replaces fields", () => {
    const e = entry({ kind: "watch", body: "", criteria: "x", gate: { type: "script", script: "check.sh" } });
    store.update(e.id, { criteria: "y", gate: { type: "script", script: "other.sh" } });
    expect(store.get(e.id)!.criteria).toBe("y");
    expect(store.get(e.id)!.gate).toEqual({ type: "script", script: "other.sh" });
  });

  test("entryName falls back to the criteria's first line", () => {
    expect(entryName({ body: "", criteria: "\n  bank mail\nmore" })).toBe("bank mail");
  });
});
