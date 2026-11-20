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
