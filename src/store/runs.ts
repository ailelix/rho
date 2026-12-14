/**
 * Run records: Activity's row per run. An agent run (chat, cron task, subagent, goal round, resume, peer,
 * upkeep) gets one from the Router's run loop; a job trigger and a Watch check with new items or a failure
 * get one from the scheduler though they run no agent. Tokens and cost are joined from `usage.run_id`, never
 * copied, so a run's model calls (including approvals and triage) attribute to exactly one row.
 */
import type { Database } from "bun:sqlite";

export const RUN_KINDS = ["chat", "cron", "job", "watch", "subagent", "goal", "resume", "peer", "upkeep"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

export const RUN_STATUSES = ["running", "done", "failed", "stopped", "interrupted"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

/** A step the owner's absence skipped; it is listed in the reply and pinned in Activity until dismissed. */
export interface SkippedStep {
  tool: string;
  detail: string;
}

export interface RunRecord {
  id: string;
  kind: RunKind;
  sessionId: string | null;
  place: string | null;
  cronEntryId: string | null;
  trigger: string;
  startedAt: number;
  endedAt: number | null;
  status: RunStatus;
  turns: number | null;
  replyHead: string | null;
  skipped: SkippedStep[];
  skippedDismissed: boolean;
  errorDismissed: boolean;
  notResumed: boolean;
}

/** A record with its usage join: total tokens, cost (null when unknown), calls, and skipped count. */
export interface RunSummary extends RunRecord {
  tokens: number;
  cost: number | null;
  calls: number;
  skippedCount: number;
}

export interface RunStartInput {
  id: string;
  kind: RunKind;
  trigger: string;
  startedAt?: number;
  sessionId?: string | null;
  place?: string | null;
  cronEntryId?: string | null;
}

export interface RunFinishInput {
  status: RunStatus;
  endedAt?: number;
  turns?: number | null;
  replyHead?: string | null;
  skipped?: readonly SkippedStep[];
}

export interface RunListOptions {
  kinds?: readonly RunKind[];
  place?: string;
  entryId?: string;
  before?: number;
  limit?: number;
}

interface RunRow {
  id: string;
  kind: string;
  session_id: string | null;
  place: string | null;
  cron_entry_id: string | null;
  trigger: string;
  started_at: number;
  ended_at: number | null;
  status: string;
  turns: number | null;
  reply_head: string | null;
  skipped: string;
  skipped_dismissed: number;
  error_dismissed: number;
  not_resumed: number;
}

interface SummaryRow extends RunRow {
  tokens: number | null;
  cost: number | null;
  calls: number | null;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
export const SKIPPED_PIN_DAYS = 7;
export const ERROR_PIN_DAYS = SKIPPED_PIN_DAYS;

const isKind = (v: string): v is RunKind => (RUN_KINDS as readonly string[]).includes(v);
const isStatus = (v: string): v is RunStatus => (RUN_STATUSES as readonly string[]).includes(v);

function parseSkipped(raw: string): SkippedStep[] {
  try {
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    const out: SkippedStep[] = [];
    for (const item of v) {
      if (typeof item !== "object" || item === null) continue;
      const r = item as Record<string, unknown>;
      if (typeof r.tool !== "string" || typeof r.detail !== "string") continue;
      out.push({ tool: r.tool, detail: r.detail });
    }
    return out;
  } catch {
    return [];
  }
}

function toRecord(r: RunRow): RunRecord {
  return {
    id: r.id,
    kind: isKind(r.kind) ? r.kind : "chat",
    sessionId: r.session_id,
    place: r.place,
    cronEntryId: r.cron_entry_id,
    trigger: r.trigger,
    startedAt: r.started_at,
    endedAt: r.ended_at,
    status: isStatus(r.status) ? r.status : "failed",
    turns: r.turns,
    replyHead: r.reply_head,
    skipped: parseSkipped(r.skipped),
    skippedDismissed: r.skipped_dismissed === 1,
    errorDismissed: r.error_dismissed === 1,
    notResumed: r.not_resumed === 1,
  };
}

function toSummary(r: SummaryRow): RunSummary {
  const rec = toRecord(r);
  return {
    ...rec,
    tokens: r.tokens ?? 0,
    cost: r.cost,
    calls: r.calls ?? 0,
    skippedCount: rec.skipped.length,
  };
}

const USAGE_JOIN = `
  LEFT JOIN (
    SELECT run_id,
      COALESCE(SUM(input), 0) + COALESCE(SUM(output), 0) + COALESCE(SUM(cache_read), 0)
        + COALESCE(SUM(cache_write), 0) + COALESCE(SUM(reasoning), 0) AS tokens,
      SUM(cost) AS cost,
      COUNT(*) AS calls
    FROM usage WHERE run_id IS NOT NULL GROUP BY run_id
  ) u ON u.run_id = r.id`;

export class RunStore {
  private readonly now: () => number;
  private readonly onChange: ((record: RunRecord) => void) | undefined;

  constructor(
    private readonly db: Database,
    o: { now?: () => number; onChange?: (record: RunRecord) => void } = {},
  ) {
    this.now = o.now ?? Date.now;
    this.onChange = o.onChange;
  }

  start(o: RunStartInput): RunRecord {
    const startedAt = o.startedAt ?? this.now();
    this.db.query(
      `INSERT INTO runs(id, kind, session_id, place, cron_entry_id, trigger, started_at, status, skipped)
       VALUES(?, ?, ?, ?, ?, ?, ?, 'running', '[]')`,
    ).run(
      o.id,
      o.kind,
      o.sessionId ?? null,
      o.place ?? null,
      o.cronEntryId ?? null,
      o.trigger,
      startedAt,
    );
    const rec = this.get(o.id)!;
    this.onChange?.(rec);
    return rec;
  }

  finish(id: string, f: RunFinishInput): RunRecord | undefined {
    const sets: string[] = ["status = ?"];
    const args: (string | number | null)[] = [f.status];
    sets.push("ended_at = ?");
    args.push(f.endedAt ?? this.now());
    if (f.turns !== undefined) { sets.push("turns = ?"); args.push(f.turns); }
    if (f.replyHead !== undefined) { sets.push("reply_head = ?"); args.push(f.replyHead); }
    if (f.skipped !== undefined) { sets.push("skipped = ?"); args.push(JSON.stringify(f.skipped)); }
    this.db.query(`UPDATE runs SET ${sets.join(", ")} WHERE id = ?`).run(...args, id);
    const rec = this.get(id);
    if (rec) this.onChange?.(rec);
    return rec;
  }

  get(id: string): RunRecord | undefined {
    const r = this.db.query("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | null;
    return r ? toRecord(r) : undefined;
  }

  summary(id: string): RunSummary | undefined {
    const r = this.db.query(`SELECT r.*, u.tokens AS tokens, u.cost AS cost, u.calls AS calls
      FROM runs r ${USAGE_JOIN} WHERE r.id = ?`).get(id) as SummaryRow | null;
    return r ? toSummary(r) : undefined;
  }

  list(o: RunListOptions = {}): RunSummary[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    const kinds = (o.kinds ?? []).filter(isKind);
    if (kinds.length > 0) {
      where.push(`r.kind IN (${kinds.map(() => "?").join(", ")})`);
      args.push(...kinds);
    }
    if (o.place !== undefined) { where.push("r.place = ?"); args.push(o.place); }
    if (o.entryId !== undefined) { where.push("r.cron_entry_id = ?"); args.push(o.entryId); }
    if (o.before !== undefined) { where.push("r.started_at < ?"); args.push(o.before); }
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(o.limit ?? DEFAULT_LIMIT)));
    const rows = this.db.query(
      `SELECT r.*, u.tokens AS tokens, u.cost AS cost, u.calls AS calls
       FROM runs r ${USAGE_JOIN}
       ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`,
    ).all(...args, limit) as SummaryRow[];
    return rows.map(toSummary);
  }

  /** Runs still marked running (a live one, or a crash's leftovers before `markInterrupted`). */
  running(limit = MAX_LIMIT): RunSummary[] {
    const rows = this.db.query(
      `SELECT r.*, u.tokens AS tokens, u.cost AS cost, u.calls AS calls
       FROM runs r ${USAGE_JOIN} WHERE r.status = 'running'
       ORDER BY r.started_at DESC, r.rowid DESC LIMIT ?`,
    ).all(limit) as SummaryRow[];
    return rows.map(toSummary);
  }

  /** Recent runs that skipped steps for the owner, newest first; dismissed ones are already gone from the pin. */
  recentlySkipped(since: number, limit = DEFAULT_LIMIT): RunRecord[] {
    const rows = this.db.query(
      `SELECT * FROM runs
       WHERE skipped != '[]' AND skipped_dismissed = 0 AND started_at >= ?
       ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(since, limit) as RunRow[];
    return rows.map(toRecord);
  }

  dismissSkipped(id: string): boolean {
    const r = this.db.query("UPDATE runs SET skipped_dismissed = 1 WHERE id = ?").run(id);
    return r.changes > 0;
  }

  /** Recent background errors (non-chat failures, or interrupted runs rho did not resume), newest first. */
  recentErrors(since: number, limit = DEFAULT_LIMIT): RunRecord[] {
    const rows = this.db.query(
      `SELECT * FROM runs
       WHERE error_dismissed = 0
         AND started_at >= ?
         AND ((status = 'failed' AND kind <> 'chat') OR (status = 'interrupted' AND not_resumed = 1))
       ORDER BY started_at DESC, rowid DESC LIMIT ?`,
    ).all(since, limit) as RunRow[];
    return rows.map(toRecord);
  }

  dismissError(id: string): boolean {
    const r = this.db.query("UPDATE runs SET error_dismissed = 1 WHERE id = ?").run(id);
    return r.changes > 0;
  }

  /**
   * Dismisses the listed runs that are background errors: the ones the owner saw on the page, so an error that
   * landed after the list was drawn stays. Ids that are not errors are ignored.
   */
  dismissErrors(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const r = this.db.query(
      `UPDATE runs SET error_dismissed = 1
       WHERE error_dismissed = 0
         AND id IN (${ids.map(() => "?").join(", ")})
         AND ((status = 'failed' AND kind <> 'chat') OR (status = 'interrupted' AND not_resumed = 1))`,
    ).run(...ids);
    return r.changes;
  }

  /** Marks the newest unmarked interrupted run for a session or cron entry as not resumed, with the reason. */
  markNotResumed(match: { sessionId: string } | { cronEntryId: string }, reason: string): boolean {
    const col = "sessionId" in match ? "session_id" : "cron_entry_id";
    const val = "sessionId" in match ? match.sessionId : match.cronEntryId;
    const r = this.db.query(
      `UPDATE runs SET not_resumed = 1, reply_head = ?
       WHERE id = (
         SELECT id FROM runs
         WHERE ${col} = ? AND status = 'interrupted' AND not_resumed = 0
         ORDER BY started_at DESC, rowid DESC LIMIT 1
       )`,
    ).run(reason, val);
    return r.changes > 0;
  }

  /** Drops a row that should not exist (a Watch check with no new items). */
  remove(id: string): void {
    this.db.query("DELETE FROM runs WHERE id = ?").run(id);
  }

  /** Startup: a `running` row left by a crash becomes `interrupted`; a resumed run gets its own `resume` row. */
  markInterrupted(now = this.now()): number {
    const r = this.db.query(
      "UPDATE runs SET status = 'interrupted', ended_at = COALESCE(ended_at, ?) WHERE status = 'running'",
    ).run(now);
    return r.changes;
  }

  /** Retention: deletes runs started before `before`. */
  pruneBefore(before: number): number {
    const r = this.db.query("DELETE FROM runs WHERE started_at < ?").run(before);
    return r.changes;
  }
}
