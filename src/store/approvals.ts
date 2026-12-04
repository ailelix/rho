/**
 * Approval records: one row per tool call that actually needed approval (the policy did not return `run`).
 * The row keeps what the owner has to audit now that more decisions are automated: the caller, the call's
 * detail (cut to 500 characters), the outcome word, who decided (rule / approval model / owner / none) and why.
 * Calls that ran without approval are not recorded.
 */
import type { Database } from "bun:sqlite";

export const APPROVAL_DECIDERS = ["rule", "model", "owner", "none"] as const;
export type ApprovalDeciderKind = (typeof APPROVAL_DECIDERS)[number];

export const APPROVAL_DETAIL_MAX = 500;

export interface ApprovalRecordInput {
  runId?: string | null;
  sessionId?: string | null;
  place: string;
  at: number;
  tool: string;
  detail: string;
  outcome: string;
  decidedBy: ApprovalDeciderKind;
  reason?: string | null;
}

export interface ApprovalRecord {
  id: number;
  runId: string | null;
  sessionId: string | null;
  place: string | null;
  at: number;
  tool: string;
  detail: string;
  outcome: string;
  decidedBy: ApprovalDeciderKind;
  reason: string | null;
}

interface ApprovalRow {
  id: number;
  run_id: string | null;
  session_id: string | null;
  place: string | null;
  at: number;
  tool: string;
  detail: string;
  outcome: string;
  decided_by: string;
  reason: string | null;
}

const isDecider = (v: string): v is ApprovalDeciderKind => (APPROVAL_DECIDERS as readonly string[]).includes(v);

const toRecord = (r: ApprovalRow): ApprovalRecord => ({
  id: r.id,
  runId: r.run_id,
  sessionId: r.session_id,
  place: r.place,
  at: r.at,
  tool: r.tool,
  detail: r.detail,
  outcome: r.outcome,
  decidedBy: isDecider(r.decided_by) ? r.decided_by : "none",
  reason: r.reason,
});

export class ApprovalRecordStore {
  constructor(private readonly db: Database) {}

  add(o: ApprovalRecordInput): number {
    const r = this.db.query(
      `INSERT INTO approval_records(run_id, session_id, place, at, tool, detail, outcome, decided_by, reason)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      o.runId ?? null,
      o.sessionId ?? null,
      o.place,
      o.at,
      o.tool,
      o.detail.slice(0, APPROVAL_DETAIL_MAX),
      o.outcome,
      o.decidedBy,
      o.reason ?? null,
    );
    return Number(r.lastInsertRowid);
  }

  listByRun(runId: string): ApprovalRecord[] {
    const rows = this.db.query("SELECT * FROM approval_records WHERE run_id = ? ORDER BY at ASC, id ASC").all(runId) as ApprovalRow[];
    return rows.map(toRecord);
  }

  /** Counts per run id, for the Activity timeline. Runs with no approval record are absent from the map. */
  countsByRun(runIds: readonly string[]): Map<string, number> {
    const out = new Map<string, number>();
    for (let i = 0; i < runIds.length; i += 500) {
      const chunk = runIds.slice(i, i + 500);
      if (chunk.length === 0) continue;
      const marks = chunk.map(() => "?").join(", ");
      const rows = this.db.query(
        `SELECT run_id, COUNT(*) AS n FROM approval_records WHERE run_id IN (${marks}) GROUP BY run_id`,
      ).all(...chunk) as { run_id: string; n: number }[];
      for (const r of rows) out.set(r.run_id, r.n);
    }
    return out;
  }

  /** Retention: deletes records made before `before`. */
  pruneBefore(before: number): number {
    const r = this.db.query("DELETE FROM approval_records WHERE at < ?").run(before);
    return r.changes;
  }
}
