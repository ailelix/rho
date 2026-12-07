/**
 * A watch's own rows in `rho.db`: which items it has seen, its gate state, what triage made of each item,
 * and the pending context a place's next owner message picks up. Entries and triggers stay in CronStore.
 */
import type { Database } from "bun:sqlite";

/** The latest 2000 seen hashes per entry are enough to recognise a poll's items without growing forever. */
const SEEN_MAX = 2000;
/** History is pruned by plan 03; until then a check drops its entry's rows older than this. */
export const HISTORY_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** Pending context is for the next message or two; an owner away longer gets the notice, not a wall of old items. */
export const PENDING_MAX_AGE_MS = 24 * 60 * 60_000;

export interface WatchState {
  entryId: string;
  lastCheckAt?: Date;
  lastNoticeAt?: Date;
  /** undefined before the first check after creation. */
  gateOk?: boolean;
  gateError?: string;
}

export interface WatchHistoryRow {
  id: string;
  entryId: string;
  at: Date;
  /** The raw item, cut to 4 KiB. */
  item: string;
  important: boolean;
  summary: string;
}

export interface WatchPendingRow {
  place: string;
  entryId: string;
  at: Date;
  text: string;
}

interface StateRow {
  entry_id: string; last_check_at: number | null; last_notice_at: number | null;
  gate_ok: number | null; gate_error: string | null;
}

interface HistoryRow {
  id: string; entry_id: string; at: number; item: string; important: number; summary: string;
}

interface PendingRow { rowid: number; place: string; entry_id: string; at: number; text: string }

export class WatchStore {
  constructor(private readonly db: Database) {}

  /** Which of `hashes` this entry has already seen. Chunked to stay under SQLite's bound-variable limit. */
  seen(entryId: string, hashes: readonly string[]): Set<string> {
    const found = new Set<string>();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      if (chunk.length === 0) continue;
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db.query(`SELECT hash FROM watch_seen WHERE entry_id = ? AND hash IN (${marks})`)
        .all(entryId, ...chunk) as { hash: string }[];
      for (const r of rows) found.add(r.hash);
    }
    return found;
  }

  /** Which of `hashes` this entry has seen at or after `since`. Chunked to stay under SQLite's bound-variable limit. */
  seenSince(entryId: string, hashes: readonly string[], since: Date): Set<string> {
    const found = new Set<string>();
    const sinceMs = since.getTime();
    for (let i = 0; i < hashes.length; i += 500) {
      const chunk = hashes.slice(i, i + 500);
      if (chunk.length === 0) continue;
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db
        .query(`SELECT hash FROM watch_seen WHERE entry_id = ? AND at >= ? AND hash IN (${marks})`)
        .all(entryId, sinceMs, ...chunk) as { hash: string }[];
      for (const r of rows) found.add(r.hash);
    }
    return found;
  }

  /** Records items as seen and keeps only the latest 2000 for the entry. */
  markSeen(entryId: string, hashes: readonly string[], at: Date): void {
    if (hashes.length === 0) return;
    this.db.transaction(() => {
      const insert = this.db.query("INSERT OR REPLACE INTO watch_seen(entry_id, hash, at) VALUES(?, ?, ?)");
      for (const hash of new Set(hashes)) insert.run(entryId, hash, at.getTime());
      this.db.query(
        `DELETE FROM watch_seen WHERE entry_id = ? AND rowid NOT IN (
           SELECT rowid FROM watch_seen WHERE entry_id = ? ORDER BY at DESC, rowid DESC LIMIT ?)`,
      ).run(entryId, entryId, SEEN_MAX);
    })();
  }

  state(entryId: string): WatchState | undefined {
    const r = this.db.query("SELECT * FROM watch_state WHERE entry_id = ?").get(entryId) as StateRow | null;
    if (!r) return undefined;
    return {
      entryId: r.entry_id,
      ...(r.last_check_at !== null ? { lastCheckAt: new Date(r.last_check_at) } : {}),
      ...(r.last_notice_at !== null ? { lastNoticeAt: new Date(r.last_notice_at) } : {}),
      ...(r.gate_ok !== null ? { gateOk: r.gate_ok === 1 } : {}),
      ...(r.gate_error !== null ? { gateError: r.gate_error } : {}),
    };
  }

  /** Creates the state row or updates just the fields given, leaving the rest alone. */
  private setState(entryId: string, patch: Partial<Omit<WatchState, "entryId">>): void {
    this.db.query("INSERT OR IGNORE INTO watch_state(entry_id) VALUES(?)").run(entryId);
    const sets: string[] = [];
    const args: (string | number | null)[] = [];
    if (patch.lastCheckAt !== undefined) { sets.push("last_check_at = ?"); args.push(patch.lastCheckAt.getTime()); }
    if (patch.lastNoticeAt !== undefined) { sets.push("last_notice_at = ?"); args.push(patch.lastNoticeAt.getTime()); }
    if ("gateOk" in patch) { sets.push("gate_ok = ?"); args.push(patch.gateOk === undefined ? null : patch.gateOk ? 1 : 0); }
    if ("gateError" in patch) { sets.push("gate_error = ?"); args.push(patch.gateError ?? null); }
    if (sets.length === 0) return;
    this.db.query(`UPDATE watch_state SET ${sets.join(", ")} WHERE entry_id = ?`).run(...args, entryId);
  }

  setChecked(entryId: string, at: Date): void {
    this.setState(entryId, { lastCheckAt: at });
  }

  setGate(entryId: string, ok: boolean, error: string | undefined, at: Date): void {
    this.setState(entryId, { gateOk: ok, gateError: error, lastCheckAt: at });
  }

  setNoticed(entryId: string, at: Date): void {
    this.setState(entryId, { lastNoticeAt: at });
  }

  /** A new or changed gate starts fresh: no notice history and gate state OK. Seen hashes are kept. */
  reset(entryId: string, at: Date): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM watch_state WHERE entry_id = ?").run(entryId);
      this.db.query("INSERT INTO watch_state(entry_id, last_check_at, gate_ok) VALUES(?, ?, 1)").run(entryId, at.getTime());
    })();
  }

  addHistory(rows: readonly Omit<WatchHistoryRow, "id">[]): void {
    if (rows.length === 0) return;
    this.db.transaction(() => {
      const insert = this.db.query("INSERT INTO watch_history(id, entry_id, at, item, important, summary) VALUES(?, ?, ?, ?, ?, ?)");
      for (const r of rows) insert.run(crypto.randomUUID(), r.entryId, r.at.getTime(), r.item, r.important ? 1 : 0, r.summary);
    })();
  }

  history(o: { entryId?: string; since?: Date; importantOnly?: boolean; limit?: number } = {}): WatchHistoryRow[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.entryId !== undefined) { where.push("entry_id = ?"); args.push(o.entryId); }
    if (o.since !== undefined) { where.push("at >= ?"); args.push(o.since.getTime()); }
    if (o.importantOnly) where.push("important = 1");
    const sql = `SELECT * FROM watch_history ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid ASC LIMIT ?`;
    return (this.db.query(sql).all(...args, o.limit ?? 50) as HistoryRow[]).map((r) => ({
      id: r.id,
      entryId: r.entry_id,
      at: new Date(r.at),
      item: r.item,
      important: r.important === 1,
      summary: r.summary,
    }));
  }

  /** Drops this entry's history older than `before`. */
  pruneHistory(entryId: string, before: Date): void {
    this.db.query("DELETE FROM watch_history WHERE entry_id = ? AND at < ?").run(entryId, before.getTime());
  }

  /** Retention: drops every entry's history older than `before` (nightly upkeep, not per check). */
  pruneHistoryBefore(before: Date): number {
    const r = this.db.query("DELETE FROM watch_history WHERE at < ?").run(before.getTime());
    return r.changes;
  }

  /** Queues raw important items for the next owner message at `place`. */
  queuePending(rows: readonly Omit<WatchPendingRow, "place">[], place: string): void {
    if (rows.length === 0) return;
    const insert = this.db.query("INSERT INTO watch_pending(place, entry_id, at, text) VALUES(?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const r of rows) insert.run(place, r.entryId, r.at.getTime(), r.text);
    })();
  }

  /**
   * Takes and deletes a place's pending rows, oldest first. Rows older than 24 h are dropped rather than
   * handed over: they are stale context, and their notice is already in the transcript.
   */
  takePending(place: string, now: Date): WatchPendingRow[] {
    return this.db.transaction(() => {
      this.db.query("DELETE FROM watch_pending WHERE at < ?").run(now.getTime() - PENDING_MAX_AGE_MS);
      const rows = this.db.query("SELECT rowid, * FROM watch_pending WHERE place = ? ORDER BY at ASC, rowid ASC")
        .all(place) as PendingRow[];
      if (rows.length > 0) {
        const del = this.db.query("DELETE FROM watch_pending WHERE rowid = ?");
        for (const r of rows) del.run(r.rowid);
      }
      return rows.map((r) => ({ place: r.place, entryId: r.entry_id, at: new Date(r.at), text: r.text }));
    })();
  }
}
