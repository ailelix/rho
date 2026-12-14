import { createHash, randomBytes } from "node:crypto";
import { Database } from "bun:sqlite";
import type { PeerRequest } from "../utils/peer.ts";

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
  // v1's per-place session and title records; sessions replaces both, and nothing is carried over.
  `DROP TABLE places`,
  // v2 plan 3: the session's step list, shown in progress, /session info and the TUI status line.
  `CREATE TABLE plans(session_id TEXT PRIMARY KEY, steps TEXT NOT NULL)`,
  // Plan 1 left v1's titles table behind (its drop was in the plan, not the code); it goes now.
  `DROP TABLE titles`,
  // v4 plan 1: per-entry role & built-in upkeep marker on cron_entries, plus key-value meta for one-time seeding.
  `ALTER TABLE cron_entries ADD COLUMN role TEXT`,
  `ALTER TABLE cron_entries ADD COLUMN upkeep INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // v5 plan 1: usage ledger for every model call.
  `CREATE TABLE usage(
     id INTEGER PRIMARY KEY,
     at INTEGER NOT NULL,
     provider TEXT NOT NULL,
     model TEXT NOT NULL,
     source TEXT NOT NULL,
     role TEXT,
     session_id TEXT,
     cron_entry_id TEXT,
     input INTEGER NOT NULL,
     output INTEGER NOT NULL,
     cache_read INTEGER NOT NULL,
     cache_write INTEGER NOT NULL,
     reasoning INTEGER NOT NULL,
     cost REAL)`,
  `CREATE INDEX usage_at ON usage(at)`,
  `CREATE INDEX usage_provider_model ON usage(provider, model)`,
  `CREATE INDEX usage_source ON usage(source)`,
  // v5 plan 2: hashed browser session tokens (30-day sliding TTL).
  `CREATE TABLE web_sessions(token_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL)`,
  // v5: a short name per cron entry, shown in place of its body; the seeded upkeep entry gets its name.
  `ALTER TABLE cron_entries ADD COLUMN name TEXT`,
  `UPDATE cron_entries SET name = 'Memory upkeep' WHERE upkeep = 1`,
  // v6 plan 2: persist running state and crash-loop guard across restarts for sessions and cron triggers.
  `ALTER TABLE sessions ADD COLUMN running INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE sessions ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE cron_triggers ADD COLUMN session_file TEXT`,
  `ALTER TABLE cron_triggers ADD COLUMN resume_count INTEGER NOT NULL DEFAULT 0`,
  // v6 plan 2: the owner's own words in the running run (JSON array), so a resumed run's approvals see them.
  `ALTER TABLE sessions ADD COLUMN run_owner_texts TEXT`,
  // /goal: per-session pinned goal state across runs and restarts.
  `CREATE TABLE IF NOT EXISTS goals (
    session_id TEXT PRIMARY KEY,
    text TEXT NOT NULL,
    max_rounds INTEGER NOT NULL,
    max_hours REAL NOT NULL,
    round INTEGER NOT NULL,
    started_at INTEGER NOT NULL,
    status TEXT NOT NULL,
    last_verdict TEXT
  )`,
  // A2A peer provenance for the run left running, so a resume keeps labelling it as a peer request.
  `ALTER TABLE sessions ADD COLUMN run_peer TEXT`,
  // v9 plan 2: a watch's gate and criteria on the entry, plus its seen-item, state, history and pending tables.
  `ALTER TABLE cron_entries ADD COLUMN gate TEXT`,
  `ALTER TABLE cron_entries ADD COLUMN criteria TEXT`,
  `CREATE TABLE watch_seen(
     entry_id TEXT NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL,
     PRIMARY KEY(entry_id, hash))`,
  `CREATE TABLE watch_state(
     entry_id TEXT PRIMARY KEY, last_check_at INTEGER, last_notice_at INTEGER,
     gate_ok INTEGER, gate_error TEXT)`,
  `CREATE TABLE watch_history(
     id TEXT PRIMARY KEY, entry_id TEXT NOT NULL, at INTEGER NOT NULL,
     item TEXT NOT NULL, important INTEGER NOT NULL, summary TEXT NOT NULL)`,
  `CREATE INDEX watch_history_entry ON watch_history(entry_id, at DESC)`,
  `CREATE INDEX watch_history_at ON watch_history(at DESC)`,
  `CREATE TABLE watch_pending(
     place TEXT NOT NULL, entry_id TEXT NOT NULL, at INTEGER NOT NULL, text TEXT NOT NULL)`,
  `CREATE INDEX watch_pending_place ON watch_pending(place, at)`,
  // v9 plan 3: one row per run (agent or trigger), with Activity's status, reply head and skipped steps.
  `CREATE TABLE runs(
     id TEXT PRIMARY KEY,
     kind TEXT NOT NULL,
     session_id TEXT,
     place TEXT,
     cron_entry_id TEXT,
     trigger TEXT NOT NULL,
     started_at INTEGER NOT NULL,
     ended_at INTEGER,
     status TEXT NOT NULL,
     turns INTEGER,
     reply_head TEXT,
     skipped TEXT NOT NULL DEFAULT '[]',
     skipped_dismissed INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX runs_started ON runs(started_at DESC)`,
  `CREATE INDEX runs_status ON runs(status)`,
  `CREATE INDEX runs_session ON runs(session_id)`,
  `CREATE INDEX runs_cron_entry ON runs(cron_entry_id)`,
  // v9 plan 3: the usage ledger joins a run's model calls, approvals and triage to its run record.
  `ALTER TABLE usage ADD COLUMN run_id TEXT`,
  `CREATE INDEX usage_run ON usage(run_id)`,
  // v9 plan 3: every call that needed approval, who decided it and why, linked to its run record.
  `CREATE TABLE approval_records(
     id INTEGER PRIMARY KEY,
     run_id TEXT,
     session_id TEXT,
     place TEXT,
     at INTEGER NOT NULL,
     tool TEXT NOT NULL,
     detail TEXT NOT NULL,
     outcome TEXT NOT NULL,
     decided_by TEXT NOT NULL,
     reason TEXT)`,
  `CREATE INDEX approval_records_run ON approval_records(run_id)`,
  `CREATE INDEX approval_records_at ON approval_records(at DESC)`,
  // v11 plan 3: webhook triggers, per-entry token hash, watch dedup switch, and stored payload.
  `ALTER TABLE cron_entries ADD COLUMN webhook_token_hash TEXT`,
  `ALTER TABLE cron_entries ADD COLUMN dedup INTEGER`,
  `ALTER TABLE cron_triggers ADD COLUMN payload TEXT`,
  // v13 batch 4: background error triage flags on runs.
  `ALTER TABLE runs ADD COLUMN error_dismissed INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE runs ADD COLUMN not_resumed INTEGER NOT NULL DEFAULT 0`,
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
  running: boolean;
  resumeCount: number;
  /** The owner's messages in the run left running (its prompt, then any steers); [] when none were recorded. */
  runOwnerTexts: string[];
  /** The A2A peer request behind the run left running, or null for an owner/cron run. */
  runPeer: PeerRequest | null;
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
  running: number;
  resume_count: number;
  run_owner_texts: string | null;
  run_peer: string | null;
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
  running: r.running === 1,
  resumeCount: r.resume_count,
  runOwnerTexts: parseOwnerTexts(r.run_owner_texts),
  runPeer: parsePeer(r.run_peer),
});

function parsePeer(raw: string | null): PeerRequest | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    if (v && typeof v === "object" && "from" in v && "text" in v && typeof v.from === "string" && typeof v.text === "string") {
      return { from: v.from, text: v.text };
    }
  } catch { /* a bad row is no peer provenance */ }
  return null;
}

function parseOwnerTexts(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const v: unknown = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((t): t is string => typeof t === "string") : [];
  } catch {
    return [];
  }
}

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

  /** Every place a session is attached to or reports to, with its last known title, most recently active first. */
  places(): { id: string; title: string }[] {
    const rows = this.db.query(
      `SELECT place AS id, title, MAX(last_active) AS at FROM (
         SELECT attached_place AS place, attached_title AS title, last_active FROM sessions WHERE attached_place IS NOT NULL
         UNION ALL
         SELECT report_place, report_title, last_active FROM sessions
       ) GROUP BY place ORDER BY at DESC`,
    ).all() as { id: string; title: string | null }[];
    return rows.map((r) => ({ id: r.id, title: r.title ?? r.id }));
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

  setRunning(id: string, running: boolean): void {
    this.db.query("UPDATE sessions SET running = ? WHERE id = ?").run(running ? 1 : 0, id);
  }

  setResumeCount(id: string, count: number): void {
    this.db.query("UPDATE sessions SET resume_count = ? WHERE id = ?").run(count, id);
  }

  /** Records the owner's messages in the running run; null clears them when the run ends. */
  setRunOwnerTexts(id: string, texts: string[] | null): void {
    this.db.query("UPDATE sessions SET run_owner_texts = ? WHERE id = ?").run(texts === null ? null : JSON.stringify(texts), id);
  }

  /** Records the A2A peer behind the running run; null clears it when the run ends. */
  setRunPeer(id: string, peer: PeerRequest | null): void {
    this.db.query("UPDATE sessions SET run_peer = ? WHERE id = ?").run(peer === null ? null : JSON.stringify(peer), id);
  }

  /** Appends an owner message steered into the running run. */
  appendRunOwnerText(id: string, text: string): void {
    const texts = [...(this.get(id)?.runOwnerTexts ?? []), text];
    this.setRunOwnerTexts(id, texts);
  }

  /** Attached sessions on `platforms` whose last activity is older than `before`. */
  attachedIdle(platforms: ReadonlySet<string>, before: number): SessionRecord[] {
    return (this.db.query("SELECT * FROM sessions WHERE attached_place IS NOT NULL AND last_active < ? ORDER BY last_active ASC").all(before) as SessionRow[])
      .map(toSession)
      .filter((r) => platforms.has(r.platform));
  }

  /** Sessions still marked running from before a restart or crash. */
  runningSessions(): SessionRecord[] {
    return (this.db.query("SELECT * FROM sessions WHERE running = 1 ORDER BY last_active DESC, rowid DESC").all() as SessionRow[]).map(toSession);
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

export type PlanStep = { text: string; status: "pending" | "in_progress" | "done" };

/** A session's plan: replaced whole by update_plan, deleted with the session. */
export class PlanStore {
  constructor(private readonly db: Database) {}

  get(sessionId: string): PlanStep[] | undefined {
    const r = this.db.query("SELECT steps FROM plans WHERE session_id = ?").get(sessionId) as { steps: string } | null;
    return r ? JSON.parse(r.steps) as PlanStep[] : undefined;
  }

  /** An empty plan is no plan: the row is deleted. */
  set(sessionId: string, steps: PlanStep[]): void {
    if (steps.length === 0) return this.delete(sessionId);
    this.db.query("INSERT INTO plans(session_id, steps) VALUES(?, ?) ON CONFLICT(session_id) DO UPDATE SET steps = excluded.steps")
      .run(sessionId, JSON.stringify(steps));
  }

  delete(sessionId: string): void {
    this.db.query("DELETE FROM plans WHERE session_id = ?").run(sessionId);
  }
}

export type GoalStatus = "active" | "paused" | "blocked" | "budget";

export interface GoalRecord {
  sessionId: string;
  text: string;
  maxRounds: number;
  maxHours: number;
  round: number;
  startedAt: number;
  status: GoalStatus;
  lastVerdict: string | null;
}

type GoalRow = {
  session_id: string;
  text: string;
  max_rounds: number;
  max_hours: number;
  round: number;
  started_at: number;
  status: string;
  last_verdict: string | null;
};

const toGoal = (r: GoalRow): GoalRecord => ({
  sessionId: r.session_id,
  text: r.text,
  maxRounds: r.max_rounds,
  maxHours: r.max_hours,
  round: r.round,
  startedAt: r.started_at,
  status: r.status as GoalStatus,
  lastVerdict: r.last_verdict,
});

/** A session's pinned `/goal` state, persisted across runs and restarts and deleted with the session. */
export class GoalStore {
  constructor(private readonly db: Database) {}

  get(sessionId: string): GoalRecord | undefined {
    const r = this.db.query("SELECT * FROM goals WHERE session_id = ?").get(sessionId) as GoalRow | null;
    return r ? toGoal(r) : undefined;
  }

  set(goal: GoalRecord): void {
    this.db.query(
      `INSERT INTO goals(session_id, text, max_rounds, max_hours, round, started_at, status, last_verdict)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET
         text = excluded.text,
         max_rounds = excluded.max_rounds,
         max_hours = excluded.max_hours,
         round = excluded.round,
         started_at = excluded.started_at,
         status = excluded.status,
         last_verdict = excluded.last_verdict`,
    ).run(goal.sessionId, goal.text, goal.maxRounds, goal.maxHours, goal.round, goal.startedAt, goal.status, goal.lastVerdict);
  }

  delete(sessionId: string): void {
    this.db.query("DELETE FROM goals WHERE session_id = ?").run(sessionId);
  }

  /** All active goals across sessions, oldest started_at first, for restart auto-resume. */
  activeGoals(): GoalRecord[] {
    return (this.db.query("SELECT * FROM goals WHERE status = 'active' ORDER BY started_at ASC").all() as GoalRow[]).map(toGoal);
  }
}

/** Small key-value store for gateway metadata such as one-time built-in cron seeding. */
export class MetaStore {
  constructor(private readonly db: Database) {}

  get(key: string): string | undefined {
    const r = this.db.query("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null;
    return r?.value;
  }

  set(key: string, value: string): void {
    this.db.query("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}

export const WEB_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;

export const hashWebToken = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

/** Hashed browser session tokens for the WebUI (`rho_session` cookie). */
export class WebSessionStore {
  constructor(private readonly db: Database) {}

  create(now = Date.now()): string {
    const token = randomBytes(32).toString("base64url");
    this.db
      .query("INSERT INTO web_sessions(token_hash, created_at, last_seen) VALUES(?, ?, ?)")
      .run(hashWebToken(token), now, now);
    return token;
  }

  verify(token: string, now = Date.now()): boolean {
    const hash = hashWebToken(token);
    const row = this.db.query("SELECT last_seen FROM web_sessions WHERE token_hash = ?").get(hash) as { last_seen: number } | null;
    if (!row) return false;
    if (now - row.last_seen > WEB_SESSION_TTL_MS) {
      this.db.query("DELETE FROM web_sessions WHERE token_hash = ?").run(hash);
      return false;
    }
    this.db.query("UPDATE web_sessions SET last_seen = ? WHERE token_hash = ?").run(now, hash);
    return true;
  }

  delete(token: string): void {
    this.db.query("DELETE FROM web_sessions WHERE token_hash = ?").run(hashWebToken(token));
  }

  revokeAll(): void {
    this.db.query("DELETE FROM web_sessions").run();
  }

  prune(now = Date.now()): void {
    this.db.query("DELETE FROM web_sessions WHERE last_seen < ?").run(now - WEB_SESSION_TTL_MS);
  }
}
