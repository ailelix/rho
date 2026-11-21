import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GrantStore, openDb, PlaceStore, SavedRuleStore, SessionStore, TitleStore } from "../src/store/db";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-db-"));
  path = join(dir, "rho.db");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("persists across reopen", () => {
  const db = openDb(path);
  const s = new PlaceStore(db);
  s.setSession("discord:1", "/s/a.jsonl");
  s.setModelOverride("discord:1", "anthropic/sonnet");
  db.close();
  const got = new PlaceStore(openDb(path)).get("discord:1");
  expect(got).toEqual({ key: "discord:1", sessionFile: "/s/a.jsonl", modelOverride: "anthropic/sonnet" });
});

test("/new forgets session and override", () => {
  const s = new PlaceStore(openDb(path));
  s.setSession("k", "/s/a.jsonl");
  s.setModelOverride("k", "x/y");
  s.setSession("k", null);
  s.setModelOverride("k", null);
  expect(s.get("k")).toEqual({ key: "k", sessionFile: null, modelOverride: null });
  expect(s.get("missing")).toBeUndefined();
});

test("migrations are idempotent", () => {
  openDb(path).close();
  const db = openDb(path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
  db.close();
});

test("migration 2 runs on a version-1 db", () => {
  const raw = new Database(path, { create: true });
  raw.run("CREATE TABLE places(key TEXT PRIMARY KEY, session_file TEXT, model_override TEXT)");
  raw.run("PRAGMA user_version = 1");
  raw.close();
  const db = openDb(path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
  new GrantStore(db).add("s", "Bash(ls*)");
  db.close();
});

test("titles: keyed by place and session file, replaced in place", () => {
  const db = openDb(path);
  const t = new TitleStore(db);
  expect(t.get("tui:tui", "/s/a.jsonl")).toBeUndefined();
  t.set("tui:tui", "/s/a.jsonl", "Fixing the build");
  t.set("tui:tui", "/s/a.jsonl", "Tidying the repo");
  expect(t.get("tui:tui", "/s/a.jsonl")).toBe("Tidying the repo");
  expect(t.get("tui:tui", "/s/b.jsonl")).toBeUndefined();
  t.set("tui:tui", null, "no session yet");
  expect(t.get("tui:tui", null)).toBe("no session yet");
  expect(t.get("discord:dm-1", "/s/a.jsonl")).toBeUndefined();
  db.close();
  expect(new TitleStore(openDb(path)).get("tui:tui", "/s/a.jsonl")).toBe("Tidying the repo");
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
