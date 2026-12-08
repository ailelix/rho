import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GoalStore, GrantStore, openDb, PlanStore, SavedRuleStore, SessionStore, WebSessionStore } from "../../src/store/db";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-db-"));
  path = join(dir, "rho.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("migrations are idempotent", () => {
  openDb(path).close();
  const db = openDb(path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 50 });
  db.close();
});

test("migration 2 runs on a version-1 db", () => {
  const raw = new Database(path, { create: true });
  raw.run("CREATE TABLE places(key TEXT PRIMARY KEY, session_file TEXT, model_override TEXT)");
  raw.run("PRAGMA user_version = 1");
  raw.close();
  const db = openDb(path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 50 });
  new GrantStore(db).add("s", "Bash(ls*)");
  db.close();
});

test("the cron name migration names an upkeep entry seeded before names existed", () => {
  const db = openDb(path);
  const insert = `INSERT INTO cron_entries(id, kind, body, schedule_kind, schedule_value, place, timeout_seconds, created_at, upkeep)
    VALUES(?, 'task', 'prompt', 'cron', '0 3 * * *', '', 60, 0, ?)`;
  db.query(insert).run("up", 1);
  db.query(insert).run("other", 0);
  // Back to the version before names: the later columns go and the migrations re-run.
  db.run("ALTER TABLE cron_entries DROP COLUMN name");
  db.run("ALTER TABLE sessions DROP COLUMN running");
  db.run("ALTER TABLE sessions DROP COLUMN resume_count");
  db.run("ALTER TABLE cron_triggers DROP COLUMN session_file");
  db.run("ALTER TABLE cron_triggers DROP COLUMN resume_count");
  db.run("ALTER TABLE sessions DROP COLUMN run_owner_texts");
  db.run("ALTER TABLE sessions DROP COLUMN run_peer");
  db.run("ALTER TABLE cron_entries DROP COLUMN gate");
  db.run("ALTER TABLE cron_entries DROP COLUMN criteria");
  db.run("DROP TABLE IF EXISTS watch_seen");
  db.run("DROP TABLE IF EXISTS watch_state");
  db.run("DROP TABLE IF EXISTS watch_history");
  db.run("DROP TABLE IF EXISTS watch_pending");
  db.run("DROP TABLE IF EXISTS goals");
  db.run("DROP TABLE IF EXISTS runs");
  db.run("DROP TABLE IF EXISTS approval_records");
  db.run("DROP INDEX IF EXISTS usage_run");
  db.run("ALTER TABLE usage DROP COLUMN run_id");
  db.run("ALTER TABLE cron_entries DROP COLUMN webhook_token_hash");
  db.run("ALTER TABLE cron_entries DROP COLUMN dedup");
  db.run("ALTER TABLE cron_triggers DROP COLUMN payload");
  db.run("PRAGMA user_version = 19");
  db.close();
  const reopened = openDb(path);
  const names = reopened.query("SELECT id, name FROM cron_entries ORDER BY id").all();
  expect(names).toEqual([{ id: "other", name: null }, { id: "up", name: "Memory upkeep" }]);
  reopened.close();
});

test("a2a peer provenance survives with the running session and clears", () => {
  const db = openDb(path);
  const sessions = new SessionStore(db);
  sessions.create({ id: "s1", platform: "a2a", attachedPlace: null, attachedTitle: null, reportPlace: "web:web", reportTitle: "web", now: 1 });
  sessions.setRunPeer("s1", { from: "a2a:ctx-1", text: "external request" });
  db.close();
  const reopened = openDb(path);
  const store = new SessionStore(reopened);
  expect(store.get("s1")!.runPeer).toEqual({ from: "a2a:ctx-1", text: "external request" });
  store.setRunPeer("s1", null);
  expect(store.get("s1")!.runPeer).toBeNull();
  reopened.close();
});

test("migrations create usage table and indexes", () => {
  const db = openDb(":memory:");
  expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage'").get()).not.toBeNull();
  const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage'").all() as { name: string }[])
    .map((r) => r.name)
    .sort();
  expect(indexes).toEqual(["usage_at", "usage_provider_model", "usage_run", "usage_source"]);
});

test("grants: add is idempotent; list and clear are per session file", () => {
  const g = new GrantStore(openDb(":memory:"));
  g.add("a", "Bash(rm -rf*)");
  g.add("a", "Bash(rm -rf*)");
  g.add("a", "Write");
  g.add("b", "Bash(ls*)");
  expect(g.list("a")).toEqual(["Bash(rm -rf*)", "Write"]);
  g.clear("a");
  expect(g.list("a")).toEqual([]);
  expect(g.list("b")).toEqual(["Bash(ls*)"]);
});

test("saved rules persist across reopen", () => {
  const db = openDb(path);
  new SavedRuleStore(db).add(["Bash(ls*)", "Bash(ls*)", "Read"]);
  db.close();
  expect(new SavedRuleStore(openDb(path)).list()).toEqual(["Bash(ls*)", "Read"]);
});

const mk = (id: string, place: string | null, now = 1) => ({
  id, platform: "discord", attachedPlace: place, attachedTitle: place ? "DM" : null,
  reportPlace: place ?? "discord:dm-9", reportTitle: "DM", now,
});

test("migrations create sessions", () => {
  const db = openDb(":memory:");
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'sessions'").get()).not.toBeNull();
});

test("migrations drop places and titles", () => {
  const db = openDb(":memory:");
  expect(db.query("SELECT name FROM sqlite_master WHERE name IN ('places', 'titles')").all()).toEqual([]);
});

test("a session's title, file and model override persist across reopen", () => {
  const db = openDb(path);
  new SessionStore(db).create(mk("A", "discord:dm-1"));
  const s = new SessionStore(db);
  s.setFile("A", "/s/a.jsonl");
  s.setTitle("A", "Tidying the repo");
  s.setModelOverride("A", "anthropic/sonnet");
  db.close();
  expect(new SessionStore(openDb(path)).attached("discord:dm-1")).toMatchObject({
    id: "A", file: "/s/a.jsonl", title: "Tidying the repo", modelOverride: "anthropic/sonnet",
  });
});

test("attach detaches whoever was attached there", () => {
  const s = new SessionStore(openDb(":memory:"));
  s.create(mk("A", "discord:dm-1"));
  s.create(mk("B", null));
  s.attach("B", "discord:dm-1", "DM");
  expect(s.attached("discord:dm-1")!.id).toBe("B");
  const a = s.get("A")!;
  expect(a.attachedPlace).toBeNull();
  expect(a.reportPlace).toBe("discord:dm-1");
});

test("recent orders by last_active and limits", () => {
  const s = new SessionStore(openDb(":memory:"));
  s.create(mk("A", null, 1));
  s.create(mk("B", null, 2));
  s.create(mk("C", null, 3));
  s.touch("A", 10);
  expect(s.recent(2).map((r) => r.id)).toEqual(["A", "C"]);
  expect(s.ids().sort()).toEqual(["A", "B", "C"]);
  s.delete("A");
  expect(s.get("A")).toBeUndefined();
});

test("running state and resume_count persist and query via runningSessions", () => {
  const db = openDb(path);
  const s = new SessionStore(db);
  s.create(mk("A", "discord:dm-1", 1));
  s.create(mk("B", null, 2));
  expect(s.runningSessions()).toEqual([]);

  s.setRunning("A", true);
  s.setResumeCount("A", 1);
  s.setRunning("B", true);
  db.close();

  const s2 = new SessionStore(openDb(path));
  expect(s2.runningSessions().map((r) => ({ id: r.id, running: r.running, resumeCount: r.resumeCount }))).toEqual([
    { id: "B", running: true, resumeCount: 0 },
    { id: "A", running: true, resumeCount: 1 },
  ]);
  s2.setRunning("A", false);
  s2.setResumeCount("A", 0);
  expect(s2.runningSessions().map((r) => r.id)).toEqual(["B"]);
});

test("run owner texts persist, append, and clear", () => {
  const db = openDb(path);
  const s = new SessionStore(db);
  s.create(mk("A", "discord:dm-1", 1));
  expect(s.get("A")?.runOwnerTexts).toEqual([]);
  s.setRunOwnerTexts("A", ["fix the build"]);
  s.appendRunOwnerText("A", "and run the tests\nafter");
  db.close();
  const s2 = new SessionStore(openDb(path));
  expect(s2.get("A")?.runOwnerTexts).toEqual(["fix the build", "and run the tests\nafter"]);
  s2.setRunOwnerTexts("A", null);
  expect(s2.get("A")?.runOwnerTexts).toEqual([]);
});

describe("PlanStore", () => {
  test("migrations create plans", () => {
    const db = openDb(":memory:");
    expect((db.query("SELECT name FROM sqlite_master WHERE name = 'plans'").get() as { name: string } | null)?.name).toBe("plans");
  });

  test("set and get round-trip; delete clears; unknown is undefined", () => {
    const s = new PlanStore(openDb(":memory:"));
    expect(s.get("x")).toBeUndefined();
    s.set("x", [{ text: "a", status: "pending" }]);
    expect(s.get("x")).toEqual([{ text: "a", status: "pending" }]);
    s.delete("x");
    expect(s.get("x")).toBeUndefined();
  });

  test("set replaces, not appends", () => {
    const s = new PlanStore(openDb(":memory:"));
    s.set("x", [{ text: "a", status: "pending" }]);
    s.set("x", [{ text: "b", status: "in_progress" }, { text: "c", status: "done" }]);
    expect(s.get("x")).toEqual([{ text: "b", status: "in_progress" }, { text: "c", status: "done" }]);
  });
});

describe("GoalStore", () => {
  test("migrations create goals table and round-trip goal records", () => {
    const db = openDb(":memory:");
    expect((db.query("SELECT name FROM sqlite_master WHERE name = 'goals'").get() as { name: string } | null)?.name).toBe("goals");
    const s = new GoalStore(db);
    expect(s.get("A")).toBeUndefined();
    s.set({
      sessionId: "A",
      text: "ship feature",
      maxRounds: 20,
      maxHours: 4,
      round: 1,
      startedAt: 1000,
      status: "active",
      lastVerdict: null,
    });
    s.set({
      sessionId: "B",
      text: "paused goal",
      maxRounds: 10,
      maxHours: 2,
      round: 3,
      startedAt: 2000,
      status: "paused",
      lastVerdict: "CONTINUE finish tests",
    });
    expect(s.get("A")).toEqual({
      sessionId: "A",
      text: "ship feature",
      maxRounds: 20,
      maxHours: 4,
      round: 1,
      startedAt: 1000,
      status: "active",
      lastVerdict: null,
    });
    expect(s.activeGoals().map((g) => g.sessionId)).toEqual(["A"]);
    s.set({ ...s.get("A")!, round: 2, lastVerdict: "CONTINUE keep going" });
    expect(s.get("A")?.round).toBe(2);
    expect(s.get("A")?.lastVerdict).toBe("CONTINUE keep going");
    s.delete("A");
    expect(s.get("A")).toBeUndefined();
    expect(s.activeGoals()).toEqual([]);
  });
});

test("migrations drop v1's leftover titles table", () => {
  const db = openDb(":memory:");
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'titles'").get()).toBeNull();
});

describe("WebSessionStore", () => {
  test("creates hashed tokens, slides 30-day TTL, expires, and deletes", () => {
    const db = openDb(":memory:");
    const ws = new WebSessionStore(db);
    const t0 = 1_000_000;
    const token = ws.create(t0);
    const stored = db.query("SELECT token_hash, created_at, last_seen FROM web_sessions").get() as { token_hash: string; created_at: number; last_seen: number };
    expect(stored.token_hash).not.toBe(token);
    expect(stored.token_hash).toHaveLength(64);

    // Within 30 days -> slides last_seen.
    const t1 = t0 + 20 * 24 * 60 * 60_000;
    expect(ws.verify(token, t1)).toBe(true);
    const t2 = t1 + 20 * 24 * 60 * 60_000;
    expect(ws.verify(token, t2)).toBe(true);

    // Beyond 30 days idle -> expired and purged.
    const t3 = t2 + 30 * 24 * 60 * 60_000 + 1;
    expect(ws.verify(token, t3)).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM web_sessions").get()).toEqual({ n: 0 });

    const token2 = ws.create(t3);
    ws.delete(token2);
    expect(ws.verify(token2, t3 + 1)).toBe(false);
  });
});

describe("SessionStore.places", () => {
  test("lists each place a session was attached to or reports to, newest first, once each", () => {
    const s = new SessionStore(openDb(":memory:"));
    s.create({ id: "a", platform: "discord", attachedPlace: "discord:dm-1", attachedTitle: "DM", reportPlace: "discord:dm-1", reportTitle: "DM", now: 100 });
    s.create({ id: "b", platform: "telegram", attachedPlace: null, attachedTitle: null, reportPlace: "telegram:dm-9", reportTitle: "Telegram DM", now: 300 });
    s.create({ id: "c", platform: "discord", attachedPlace: "discord:ch-5", attachedTitle: "#general", reportPlace: "discord:ch-5", reportTitle: "#general", now: 200 });
    s.create({ id: "d", platform: "discord", attachedPlace: null, attachedTitle: null, reportPlace: "discord:dm-1", reportTitle: "DM", now: 50 });
    expect(s.places()).toEqual([
      { id: "telegram:dm-9", title: "Telegram DM" },
      { id: "discord:ch-5", title: "#general" },
      { id: "discord:dm-1", title: "DM" },
    ]);
  });
});
