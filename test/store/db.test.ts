import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrantStore, openDb, PlanStore, SavedRuleStore, SessionStore } from "../../src/store/db";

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
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 18 });
  db.close();
});

test("migration 2 runs on a version-1 db", () => {
  const raw = new Database(path, { create: true });
  raw.run("CREATE TABLE places(key TEXT PRIMARY KEY, session_file TEXT, model_override TEXT)");
  raw.run("PRAGMA user_version = 1");
  raw.close();
  const db = openDb(path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 18 });
  new GrantStore(db).add("s", "Bash(ls*)");
  db.close();
});

test("migrations create usage table and indexes", () => {
  const db = openDb(":memory:");
  expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage'").get()).not.toBeNull();
  const indexes = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'usage'").all() as { name: string }[])
    .map((r) => r.name)
    .sort();
  expect(indexes).toEqual(["usage_at", "usage_provider_model", "usage_source"]);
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

test("migrations drop v1's leftover titles table", () => {
  const db = openDb(":memory:");
  expect(db.query("SELECT name FROM sqlite_master WHERE name = 'titles'").get()).toBeNull();
});
