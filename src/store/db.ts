import { Database } from "bun:sqlite";

export interface PlaceRecord {
  key: string;
  sessionFile: string | null;
  modelOverride: string | null;
}

/** Ordered migrations; index + 1 is the PRAGMA user_version after applying. Append only. */
const MIGRATIONS: string[] = [
  `CREATE TABLE places(key TEXT PRIMARY KEY, session_file TEXT, model_override TEXT)`,
  `CREATE TABLE grants(session_file TEXT NOT NULL, rule TEXT NOT NULL, PRIMARY KEY(session_file, rule))`,
  `CREATE TABLE titles(place TEXT NOT NULL, session_file TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, PRIMARY KEY(place, session_file))`,
  `CREATE TABLE cron_entries(
     id TEXT PRIMARY KEY, kind TEXT NOT NULL, body TEXT NOT NULL,
     schedule_kind TEXT NOT NULL, schedule_value TEXT NOT NULL,
     place TEXT NOT NULL, pre_grants TEXT NOT NULL DEFAULT '[]',
     paused INTEGER NOT NULL DEFAULT 0, next_at INTEGER, timeout_seconds INTEGER NOT NULL,
     created_at INTEGER NOT NULL)`,
  `CREATE TABLE cron_triggers(
     id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL,
     output TEXT NOT NULL DEFAULT '', message_ids TEXT NOT NULL DEFAULT '[]')`,
  `CREATE INDEX cron_triggers_entry ON cron_triggers(entry_id, at DESC)`,
  // Every allow rule rho itself saved to rules.toml; any other allow rule in the file is a hand edit.
  `CREATE TABLE saved_rules(rule TEXT PRIMARY KEY)`,
  `CREATE TABLE sessions(id TEXT PRIMARY KEY, file TEXT, platform TEXT NOT NULL, attached_place TEXT UNIQUE, attached_title TEXT, report_place TEXT NOT NULL, report_title TEXT NOT NULL, title TEXT, model_override TEXT, created_at INTEGER NOT NULL, last_active INTEGER NOT NULL)`,
];

export function openDb(path: string): Database {
  const db = new Database(path, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  const row = db.query("PRAGMA user_version").get() as { user_version: number };
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.transaction(() => {
      db.run(MIGRATIONS[v]!);
      db.run(`PRAGMA user_version = ${v + 1}`);
    })();
  }
  return db;
}

interface PlaceRow {
  key: string;
  session_file: string | null;
  model_override: string | null;
}

export class PlaceStore {
  constructor(private readonly db: Database) {}

  get(key: string): PlaceRecord | undefined {
    const r = this.db.query("SELECT key, session_file, model_override FROM places WHERE key = ?").get(key) as PlaceRow | null;
    return r ? { key: r.key, sessionFile: r.session_file, modelOverride: r.model_override } : undefined;
  }

  setSession(key: string, sessionFile: string | null): void {
    this.db
      .query("INSERT INTO places(key, session_file) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET session_file = excluded.session_file")
      .run(key, sessionFile);
  }

  setModelOverride(key: string, ref: string | null): void {
    this.db
      .query("INSERT INTO places(key, model_override) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET model_override = excluded.model_override")
      .run(key, ref);
  }
}

export class GrantStore {
  constructor(private readonly db: Database) {}

  list(sessionFile: string): string[] {
    const rows = this.db.query("SELECT rule FROM grants WHERE session_file = ? ORDER BY rowid").all(sessionFile) as { rule: string }[];
    return rows.map((r) => r.rule);
  }

  add(sessionFile: string, rule: string): void {
    this.db.query("INSERT OR IGNORE INTO grants(session_file, rule) VALUES(?, ?)").run(sessionFile, rule);
  }

  clear(sessionFile: string): void {
    this.db.query("DELETE FROM grants WHERE session_file = ?").run(sessionFile);
  }
}

/** The allow rules rho saved to rules.toml ("Always allow"), so a hand edit can be told from them. */
export class SavedRuleStore {
  constructor(private readonly db: Database) {}

  list(): string[] {
    return (this.db.query("SELECT rule FROM saved_rules ORDER BY rowid").all() as { rule: string }[]).map((r) => r.rule);
  }

  add(rules: string[]): void {
    for (const r of rules) this.db.query("INSERT OR IGNORE INTO saved_rules(rule) VALUES(?)").run(r);
  }
}

/**
 * The short title the title role gave a session. Keyed by place and session file, so a session keeps its
 * title across restarts and /new starts without one; an unset session file is its own key.
 */
export class TitleStore {
  constructor(private readonly db: Database) {}

  get(place: string, sessionFile: string | null): string | undefined {
    const r = this.db
      .query("SELECT title FROM titles WHERE place = ? AND session_file = ?")
      .get(place, sessionFile ?? "") as { title: string } | null;
    return r?.title;
  }

  set(place: string, sessionFile: string | null, title: string): void {
    this.db
      .query("INSERT INTO titles(place, session_file, title) VALUES(?, ?, ?) ON CONFLICT(place, session_file) DO UPDATE SET title = excluded.title")
      .run(place, sessionFile ?? "", title);
  }
}

export interface SessionRecord {
  id: string;
  file: string | null;
  platform: string;
  attachedPlace: string | null;
  attachedTitle: string | null;
  reportPlace: string;
  reportTitle: string;
  title: string | null;
  modelOverride: string | null;
  createdAt: number;
  lastActive: number;
}

interface SessionRow {
  id: string;
  file: string | null;
  platform: string;
  attached_place: string | null;
  attached_title: string | null;
  report_place: string;
  report_title: string;
  title: string | null;
  model_override: string | null;
  created_at: number;
  last_active: number;
}

const toSession = (r: SessionRow): SessionRecord => ({
  id: r.id,
  file: r.file,
  platform: r.platform,
  attachedPlace: r.attached_place,
  attachedTitle: r.attached_title,
  reportPlace: r.report_place,
  reportTitle: r.report_title,
  title: r.title,
  modelOverride: r.model_override,
  createdAt: r.created_at,
  lastActive: r.last_active,
});

/** Sessions, each attached to at most one place (and a place holds at most one session) or detached. */
export class SessionStore {
  constructor(private readonly db: Database) {}

  create(r: { id: string; platform: string; attachedPlace: string | null; attachedTitle: string | null; reportPlace: string; reportTitle: string; now: number }): SessionRecord {
    this.db
      .query("INSERT INTO sessions(id, platform, attached_place, attached_title, report_place, report_title, created_at, last_active) VALUES(?, ?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.platform, r.attachedPlace, r.attachedTitle, r.reportPlace, r.reportTitle, r.now, r.now);
    return this.get(r.id)!;
  }

  get(id: string): SessionRecord | undefined {
    const r = this.db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
    return r ? toSession(r) : undefined;
  }

  attached(placeId: string): SessionRecord | undefined {
    const r = this.db.query("SELECT * FROM sessions WHERE attached_place = ?").get(placeId) as SessionRow | null;
    return r ? toSession(r) : undefined;
  }

  /** Attaches id to placeId; any other session attached there is detached with that place as its report place. */
  attach(id: string, placeId: string, placeTitle: string): void {
    this.db.transaction(() => {
      const other = this.attached(placeId);
      if (other && other.id !== id) this.detach(other.id, placeId, other.attachedTitle ?? placeTitle);
      this.db
        .query("UPDATE sessions SET attached_place = ?, attached_title = ?, report_place = ?, report_title = ? WHERE id = ?")
        .run(placeId, placeTitle, placeId, placeTitle, id);
    })();
  }

  detach(id: string, reportPlace: string, reportTitle: string): void {
    this.db
      .query("UPDATE sessions SET attached_place = NULL, attached_title = NULL, report_place = ?, report_title = ? WHERE id = ?")
      .run(reportPlace, reportTitle, id);
  }

  setReport(id: string, reportPlace: string, reportTitle: string): void {
    this.db.query("UPDATE sessions SET report_place = ?, report_title = ? WHERE id = ?").run(reportPlace, reportTitle, id);
  }

  setFile(id: string, file: string): void {
    this.db.query("UPDATE sessions SET file = ? WHERE id = ?").run(file, id);
  }

  setTitle(id: string, title: string): void {
    this.db.query("UPDATE sessions SET title = ? WHERE id = ?").run(title, id);
  }

  setModelOverride(id: string, ref: string | null): void {
    this.db.query("UPDATE sessions SET model_override = ? WHERE id = ?").run(ref, id);
  }

  touch(id: string, now: number): void {
    this.db.query("UPDATE sessions SET last_active = ? WHERE id = ?").run(now, id);
  }

  /** Newest last_active first. */
  recent(limit: number): SessionRecord[] {
    return (this.db.query("SELECT * FROM sessions ORDER BY last_active DESC, rowid DESC LIMIT ?").all(limit) as SessionRow[]).map(toSession);
  }

  ids(): string[] {
    return (this.db.query("SELECT id FROM sessions ORDER BY rowid").all() as { id: string }[]).map((r) => r.id);
  }

  delete(id: string): void {
    this.db.query("DELETE FROM sessions WHERE id = ?").run(id);
  }
}
