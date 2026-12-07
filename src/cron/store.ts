/**
 * Cron entries and triggers in `rho.db`. A trigger is claimed in one transaction with the entry's advance, so a
 * crash cannot lose or duplicate a firing.
 */
import type { Database } from "bun:sqlite";
import { nextAfter, type Schedule } from "./schedule.ts";

/** Place marker for silent cron entries (no output is posted to any platform). */
export const SILENT_PLACE = "";

/** A watch's cheap check: one fixed MCP call, or a script whose lines are the items. */
export type CronGate =
  | { type: "mcp"; server: string; tool: string; args: Record<string, unknown> }
  | { type: "script"; script: string };

export interface CronEntry {
  id: string;
  kind: "task" | "job" | "watch";
  /** A short name for lists and usage; entries made without one show their body's first line instead. */
  name?: string;
  /** A task's prompt, or a job's script path (absolute, or relative to <data_dir>/cron/scripts). */
  body: string;
  schedule: Schedule;
  /** The place it fires into, as the Router names it ("discord:dm-123"), or SILENT_PLACE ("") when silent. */
  place: string;
  /** Rules the owner agreed to when the entry was made; they raise what this entry's runs may do. */
  preGrants: string[];
  paused: boolean;
  /** Absent once a one-off has fired. */
  nextAt: Date | undefined;
  timeoutSeconds: number;
  createdAt: Date;
  /** Optional role override for tasks (defaults to "cron"). */
  role?: string;
  /** True for the built-in nightly memory upkeep task (attaches recent conversation material). */
  upkeep?: boolean;
  /** A watch's gate; absent for tasks and jobs. */
  gate?: CronGate;
  /** A watch's criteria text: what counts as important. */
  criteria?: string;
  /** SHA-256 hex digest of the webhook token, present only for webhook entries. */
  webhookTokenHash?: string;
  /** Whether a webhook watch deduplicates identical payloads within 10 minutes (defaults to true). */
  dedup?: boolean;
}

export type TriggerStatus = "claimed" | "running" | "done" | "failed" | "interrupted" | "skipped";

export interface CronTrigger {
  id: string;
  entryId: string;
  at: Date;
  status: TriggerStatus;
  output: string;
  messageIds: string[];
  sessionFile?: string;
  resumeCount?: number;
  payload?: string | null;
}

interface EntryRow {
  id: string; kind: string; body: string; schedule_kind: string; schedule_value: string; place: string;
  pre_grants: string; paused: number; next_at: number | null; timeout_seconds: number; created_at: number;
  role: string | null; upkeep: number; name: string | null; gate: string | null; criteria: string | null;
  webhook_token_hash: string | null; dedup: number | null;
}

interface TriggerRow {
  id: string; entry_id: string; at: number; status: string; output: string; message_ids: string;
  session_file: string | null; resume_count: number; payload: string | null;
}

const entryOf = (r: EntryRow): CronEntry => ({
  id: r.id,
  kind: r.kind as CronEntry["kind"],
  ...(r.name ? { name: r.name } : {}),
  body: r.body,
  schedule: r.schedule_kind === "once"
    ? { kind: "once", at: new Date(r.schedule_value) }
    : r.schedule_kind === "webhook"
      ? { kind: "webhook" }
      : { kind: "cron", expr: r.schedule_value },
  place: r.place,
  preGrants: JSON.parse(r.pre_grants) as string[],
  paused: r.paused === 1,
  nextAt: r.next_at === null ? undefined : new Date(r.next_at),
  timeoutSeconds: r.timeout_seconds,
  createdAt: new Date(r.created_at),
  ...(r.role ? { role: r.role } : {}),
  ...(r.upkeep ? { upkeep: true } : {}),
  ...(r.gate ? { gate: JSON.parse(r.gate) as CronGate } : {}),
  ...(r.criteria ? { criteria: r.criteria } : {}),
  ...(r.webhook_token_hash ? { webhookTokenHash: r.webhook_token_hash } : {}),
  ...(r.dedup !== null ? { dedup: r.dedup === 1 } : {}),
});

const triggerOf = (r: TriggerRow): CronTrigger => ({
  id: r.id,
  entryId: r.entry_id,
  at: new Date(r.at),
  status: r.status as TriggerStatus,
  output: r.output,
  messageIds: JSON.parse(r.message_ids) as string[],
  ...(r.session_file ? { sessionFile: r.session_file } : {}),
  ...(r.resume_count > 0 ? { resumeCount: r.resume_count } : {}),
  payload: r.payload,
});

const NAME_FALLBACK_CHARS = 40;

/**
 * What an entry is called: its name, else the first non-empty line of its body (or a watch's criteria),
 * cut to a short label.
 */
export function entryName(e: Pick<CronEntry, "name" | "body"> & { criteria?: string }): string {
  if (e.name?.trim()) return e.name.trim();
  const text = e.body.trim() ? e.body : e.criteria ?? "";
  const line = text.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
  return line.length <= NAME_FALLBACK_CHARS ? line : `${line.slice(0, NAME_FALLBACK_CHARS - 1)}…`;
}

const scheduleValue = (s: Schedule): string => (s.kind === "once" ? s.at.toISOString() : s.kind === "webhook" ? "" : s.expr);

export class CronStore {
  constructor(private readonly db: Database) {}

  list(): CronEntry[] {
    return (this.db.query("SELECT * FROM cron_entries ORDER BY created_at, id").all() as EntryRow[]).map(entryOf);
  }

  get(id: string): CronEntry | undefined {
    const r = this.db.query("SELECT * FROM cron_entries WHERE id = ?").get(id) as EntryRow | null;
    return r ? entryOf(r) : undefined;
  }

  add(e: Omit<CronEntry, "id" | "createdAt" | "nextAt"> & { now: Date; id?: string; timeZone: string }): CronEntry {
    const id = e.id ?? crypto.randomUUID();
    const nextAt = nextAfter(e.schedule, e.timeZone, e.now);
    this.db.query(
      `INSERT INTO cron_entries(id, kind, body, schedule_kind, schedule_value, place, pre_grants, paused, next_at, timeout_seconds, created_at, role, upkeep, name, gate, criteria, webhook_token_hash, dedup)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id, e.kind, e.body, e.schedule.kind, scheduleValue(e.schedule), e.place, JSON.stringify(e.preGrants),
      e.paused ? 1 : 0, nextAt ? nextAt.getTime() : null, e.timeoutSeconds, e.now.getTime(),
      e.role ?? null, e.upkeep ? 1 : 0, e.name?.trim() || null,
      e.gate ? JSON.stringify(e.gate) : null, e.criteria ?? null,
      e.webhookTokenHash ?? null, e.dedup === undefined ? null : e.dedup ? 1 : 0,
    );
    return this.get(id)!;
  }

  update(id: string, patch: Partial<Omit<CronEntry, "id" | "createdAt">>): void {
    const cur = this.get(id);
    if (!cur) return;
    const next = { ...cur, ...patch };
    this.db.query(
      `UPDATE cron_entries SET kind = ?, body = ?, schedule_kind = ?, schedule_value = ?, place = ?, pre_grants = ?,
       paused = ?, next_at = ?, timeout_seconds = ?, role = ?, upkeep = ?, name = ?, gate = ?, criteria = ?,
       webhook_token_hash = ?, dedup = ? WHERE id = ?`,
    ).run(
      next.kind, next.body, next.schedule.kind, scheduleValue(next.schedule), next.place, JSON.stringify(next.preGrants),
      next.paused ? 1 : 0, next.nextAt ? next.nextAt.getTime() : null, next.timeoutSeconds,
      next.role ?? null, next.upkeep ? 1 : 0, next.name?.trim() || null,
      next.gate ? JSON.stringify(next.gate) : null, next.criteria ?? null,
      next.webhookTokenHash ?? null, next.dedup === undefined ? null : next.dedup ? 1 : 0, id,
    );
  }

  /** Deletes the entry and every watch row that belongs to it. */
  remove(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM cron_entries WHERE id = ?").run(id);
      this.db.query("DELETE FROM watch_seen WHERE entry_id = ?").run(id);
      this.db.query("DELETE FROM watch_state WHERE entry_id = ?").run(id);
      this.db.query("DELETE FROM watch_history WHERE entry_id = ?").run(id);
      this.db.query("DELETE FROM watch_pending WHERE entry_id = ?").run(id);
    })();
  }

  /** Unpaused entries whose next time has arrived. */
  due(now: Date): CronEntry[] {
    return (this.db.query("SELECT * FROM cron_entries WHERE paused = 0 AND next_at IS NOT NULL AND next_at <= ? ORDER BY next_at, id")
      .all(now.getTime()) as EntryRow[]).map(entryOf);
  }

  /**
   * Claims one firing: the trigger row and the entry's advance (or retirement) land together, so a second tick
   * never sees the same time, and a crash leaves either both or neither.
   */
  claim(entry: CronEntry, at: Date, now: Date, timeZone: string): CronTrigger {
    const id = crypto.randomUUID();
    // The next firing is strictly after the one being claimed, even when `now` is a little behind it.
    const from = at.getTime() > now.getTime() ? at : now;
    const next = entry.schedule.kind === "once" ? undefined : nextAfter(entry.schedule, timeZone, from);
    this.db.transaction(() => {
      this.db.query("INSERT INTO cron_triggers(id, entry_id, at, status) VALUES(?, ?, ?, 'claimed')")
        .run(id, entry.id, at.getTime());
      this.db.query("UPDATE cron_entries SET next_at = ? WHERE id = ?")
        .run(next ? next.getTime() : null, entry.id);
    })();
    return { id, entryId: entry.id, at, status: "claimed", output: "", messageIds: [] };
  }

  /** Records a manual trigger for an immediate run without advancing the entry's scheduled `next_at`. */
  claimNow(entry: CronEntry, at: Date): CronTrigger {
    const id = crypto.randomUUID();
    this.db.query("INSERT INTO cron_triggers(id, entry_id, at, status) VALUES(?, ?, ?, 'claimed')")
      .run(id, entry.id, at.getTime());
    return { id, entryId: entry.id, at, status: "claimed", output: "", messageIds: [] };
  }

  /** Atomically checks the waiting queue cap and inserts a claimed webhook trigger with its payload. */
  claimWebhook(entry: CronEntry, at: Date, payload: string | null, maxWaiting: number): CronTrigger | "full" {
    const id = crypto.randomUUID();
    return this.db.transaction((): CronTrigger | "full" => {
      const { n } = this.db
        .query("SELECT COUNT(*) AS n FROM cron_triggers WHERE entry_id = ? AND status = 'claimed'")
        .get(entry.id) as { n: number };
      if (n >= maxWaiting) return "full";
      this.db
        .query("INSERT INTO cron_triggers(id, entry_id, at, status, payload) VALUES(?, ?, ?, 'claimed', ?)")
        .run(id, entry.id, at.getTime(), payload);
      return { id, entryId: entry.id, at, status: "claimed", output: "", messageIds: [], payload };
    })();
  }

  /** Waiting triggers (`claimed`) for an entry, oldest first (`at`, then insertion order). */
  waiting(entryId: string): CronTrigger[] {
    return (
      this.db
        .query("SELECT * FROM cron_triggers WHERE entry_id = ? AND status = 'claimed' ORDER BY at ASC, rowid ASC")
        .all(entryId) as TriggerRow[]
    ).map(triggerOf);
  }

  /** Updates or clears the stored SHA-256 hex digest of an entry's webhook token. */
  setWebhookToken(entryId: string, hash: string | null): void {
    this.db.query("UPDATE cron_entries SET webhook_token_hash = ? WHERE id = ?").run(hash, entryId);
  }

  finish(triggerId: string, o: { status: TriggerStatus; output?: string; messageIds?: string[] }): void {
    this.db.query("UPDATE cron_triggers SET status = ?, output = COALESCE(?, output), message_ids = COALESCE(?, message_ids) WHERE id = ?")
      .run(o.status, o.output ?? null, o.messageIds ? JSON.stringify(o.messageIds) : null, triggerId);
  }

  setSessionFile(triggerId: string, sessionFile: string | null): void {
    this.db.query("UPDATE cron_triggers SET session_file = ? WHERE id = ?").run(sessionFile, triggerId);
  }

  setResumeCount(triggerId: string, count: number): void {
    this.db.query("UPDATE cron_triggers SET resume_count = ? WHERE id = ?").run(count, triggerId);
  }

  /** Triggers left `claimed` or `running` by a restart or crash, oldest first. */
  pendingRecovery(): CronTrigger[] {
    return (this.db.query("SELECT * FROM cron_triggers WHERE status IN ('claimed', 'running') ORDER BY at ASC, rowid ASC").all() as TriggerRow[]).map(triggerOf);
  }

  /** Triggers left claimed or running by a crash become interrupted. Returns how many. */
  recover(): number {
    const n = (this.db.query("SELECT COUNT(*) AS n FROM cron_triggers WHERE status IN ('claimed', 'running')").get() as { n: number }).n;
    this.db.query("UPDATE cron_triggers SET status = 'interrupted' WHERE status IN ('claimed', 'running')").run();
    return n;
  }

  history(o: { limit?: number; entryId?: string; since?: Date } = {}): CronTrigger[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (o.entryId) { where.push("entry_id = ?"); args.push(o.entryId); }
    if (o.since) { where.push("at >= ?"); args.push(o.since.getTime()); }
    const sql = `SELECT * FROM cron_triggers ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, rowid DESC LIMIT ?`;
    return (this.db.query(sql).all(...args, o.limit ?? 50) as TriggerRow[]).map(triggerOf);
  }

  /** The trigger time (`at`) of the most recent successful (`done`) firing for an entry, if any. */
  lastSuccess(entryId: string): Date | undefined {
    const r = this.db.query("SELECT at FROM cron_triggers WHERE entry_id = ? AND status = 'done' ORDER BY at DESC, rowid DESC LIMIT 1").get(entryId) as { at: number } | null;
    return r ? new Date(r.at) : undefined;
  }

  /** The trigger that posted a message, so a reply to it can quote the output. */
  byMessageId(id: string): CronTrigger | undefined {
    const rows = this.db.query("SELECT * FROM cron_triggers WHERE message_ids LIKE ? ORDER BY at DESC").all(`%${JSON.stringify(id)}%`) as TriggerRow[];
    return rows.map(triggerOf).find((t) => t.messageIds.includes(id));
  }
}
