/**
 * The cron scheduler: one loop over `rho.db`. Each pass asks which entries are due, claims each in the store,
 * then runs it — a task through the Router, a job as a script — and records the outcome.
 * Nothing is kept in memory that a restart would lose; a claim is durable before any work starts.
 */
import type { Logger } from "../log.ts";
import { log as defaultLog } from "../log.ts";
import type { Place } from "../gateway/platform.ts";
import { checkScript, resolveScript, runJob } from "./job.ts";
import { isDue, nextAfter } from "./schedule.ts";
import { SILENT_PLACE, type CronEntry, type CronStore, type CronTrigger } from "./store.ts";

/** Where a trigger's output goes. The scheduler never posts itself. */
export interface CronTarget {
  /** Posts into a place by its Router id ("discord:dm-1"); returns the message ids posted, or [] when the place is gone. */
  post(place: string, text: string, triggerId: string): Promise<string[]>;
}

export type TaskOutcome = string | { skipped: string };

export interface SchedulerOptions {
  store: CronStore;
  /** Runs a task's prompt: a fresh session, the entry's role, the entry's pre-grants, unattended. Returns its reply or a skip note. */
  runTask(entry: CronEntry, trigger: CronTrigger): Promise<TaskOutcome>;
  target: CronTarget;
  dataDir: string;
  workspace: string;
  timeZone: string;
  log?: Logger;
  now?(): Date;
  everyMs?: number;
  env?: Record<string, string | undefined>;
  /** Removed from a job script's environment, as from the agent's shell. */
  hiddenEnv: readonly string[] | (() => readonly string[]);
}

const DEFAULT_TICK_MS = 30_000;

export class Scheduler {
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly everyMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private inflight = new Set<Promise<void>>();
  /** Entry ids being run right now, so one tick cannot start the same entry twice. */
  private readonly running = new Set<string>();

  constructor(private readonly o: SchedulerOptions) {
    this.log = o.log ?? defaultLog;
    this.now = o.now ?? (() => new Date());
    this.everyMs = o.everyMs ?? DEFAULT_TICK_MS;
  }

  /** Recovers leftover triggers, then starts the loop. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    const n = this.o.store.recover();
    if (n > 0) this.log.warn(`${n} cron trigger(s) were interrupted by a restart and will not be retried`, "cron");
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      // A throw from the store (a corrupted row, say) must not become an unhandled rejection that kills rho.
      void this.tick().catch((e) => this.log.error(`cron tick failed: ${(e as Error).message}`, "cron")).finally(() => this.schedule());
    }, this.everyMs);
    this.timer.unref?.();
  }

  /** Runs a pass now rather than waiting for the timer, e.g. after an entry is added or resumed. */
  nudge(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      void this.tick().catch((e) => this.log.error(`cron tick failed: ${(e as Error).message}`, "cron")).finally(() => this.schedule());
    }, 0);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    await Promise.allSettled([...this.inflight]);
  }

  /**
   * One pass: every entry due at `now`, claimed and started. The work runs off this call's path, so a slow
   * task or a job at its timeout never delays the next tick or a chat message.
   */
  async tick(): Promise<void> {
    const now = this.now();
    for (const entry of this.o.store.due(now)) {
      const at = entry.nextAt!;
      if (!isDue(at, now)) continue;
      /**
       * "Missed while rho was down" means a whole scheduled time has gone by. This is decided before the
       * in-flight check, so an entry whose previous run is still going is claimed and run late rather than
       * being claimed later against a stale time and mislabelled a skip.
       */
      const late = entry.schedule.kind === "cron" && (() => {
        const next = nextAfter(entry.schedule, this.o.timeZone, at);
        return next !== undefined && next.getTime() <= now.getTime();
      })();
      /**
       * A firing whose previous run is still going is claimed and recorded as skipped *now*, with its real
       * reason, rather than left unclaimed: leaving it would have the next tick claim a stale time and label
       * it "missed while rho was not running", which would be a lie.
       */
      if (this.running.has(entry.id)) {
        const t = this.o.store.claim(entry, at, now, this.o.timeZone);
        this.o.store.finish(t.id, { status: "skipped", output: "the previous run was still going" });
        this.log.info(`cron entry ${entry.id}: this firing was skipped because the previous run was still going`, "cron");
        continue;
      }
      const trigger = this.o.store.claim(entry, at, now, this.o.timeZone);
      if (late) {
        // A repeating entry whose time passed while rho was down: record the skip and move on.
        const next = nextAfter(entry.schedule, this.o.timeZone, now);
        this.o.store.finish(trigger.id, { status: "skipped", output: `missed while rho was not running` });
        this.log.info(`cron entry ${entry.id} skipped a missed time (${at.toISOString()}); next ${next?.toISOString() ?? "never"}`, "cron");
        continue;
      }
      this.running.add(entry.id);
      const p = this.execute(entry, trigger)
        .catch((e) => this.log.error(`cron entry ${entry.id} failed to run: ${(e as Error).message}`, "cron"))
        .finally(() => this.running.delete(entry.id));
      this.inflight.add(p);
      void p.finally(() => this.inflight.delete(p));
    }
  }

  /** Immediately launches a single manual execution of `entryId` without shifting its scheduled `nextAt`. */
  runNow(entryId: string): { ok: true; triggerId: string } | { ok: false; status: number; error: string } {
    const entry = this.o.store.get(entryId);
    if (!entry) return { ok: false, status: 404, error: `Cron entry "${entryId}" not found` };
    if (this.running.has(entry.id)) {
      return { ok: false, status: 409, error: `Cron entry "${entryId}" is already running` };
    }
    const trigger = this.o.store.claimNow(entry, this.now());
    this.running.add(entry.id);
    const p = this.execute(entry, trigger)
      .catch((e) => this.log.error(`manual cron entry ${entry.id} failed: ${(e as Error).message}`, "cron"))
      .finally(() => this.running.delete(entry.id));
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
    return { ok: true, triggerId: trigger.id };
  }

  private async execute(entry: CronEntry, trigger: CronTrigger): Promise<void> {
    this.o.store.finish(trigger.id, { status: "running" });
    this.log.info(`cron entry ${entry.id} (${entry.kind}) started`, "cron");
    const silent = entry.place === SILENT_PLACE;
    try {
      const outcome = entry.kind === "task" ? await this.runTask(entry, trigger) : await this.runJobEntry(entry, trigger);
      if (outcome === undefined) {
        this.o.store.finish(trigger.id, { status: "done" });
        return;
      }
      if (typeof outcome === "object" && "skipped" in outcome) {
        this.o.store.finish(trigger.id, { status: "skipped", output: outcome.skipped });
        this.log.info(`cron entry ${entry.id} skipped: ${outcome.skipped}`, "cron");
        return;
      }
      if (silent) {
        this.o.store.finish(trigger.id, { status: "done", output: outcome, messageIds: [] });
        this.log.info(`cron entry ${entry.id} (${entry.kind}) finished silently`, "cron");
        return;
      }
      const ids = await this.post(entry.place, outcome, trigger.id);
      this.o.store.finish(trigger.id, { status: "done", output: outcome, messageIds: ids });
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      this.o.store.finish(trigger.id, { status: "failed", output: why });
      this.log.warn(`cron entry ${entry.id} failed: ${why}`, "cron");
      if (!silent) {
        // A failing entry still tells the owner, unless the failure was that the place is gone.
        await this.post(entry.place, `⚠️ cron: ${why}`, trigger.id).catch(() => []);
      }
    }
  }

  /** A task: the Router runs it and its reply is what gets posted. */
  private async runTask(entry: CronEntry, trigger: CronTrigger): Promise<TaskOutcome> {
    return this.o.runTask(entry, trigger);
  }

  /** A job: silent posts nothing, output posts the text, a failure posts the notice, a timeout says so. */
  private async runJobEntry(entry: CronEntry, _trigger: CronTrigger): Promise<TaskOutcome | undefined> {
    const script = resolveScript(entry.body, this.o.dataDir);
    const problem = checkScript(script);
    if (problem) throw new Error(problem);
    const r = await runJob({
      script,
      workspace: this.o.workspace,
      timeoutSeconds: entry.timeoutSeconds,
      env: this.o.env ?? process.env,
      hiddenEnv: this.o.hiddenEnv,
    });
    switch (r.kind) {
      case "silent": return undefined;
      case "output": return r.text;
      case "failed": throw new Error(r.text);
      case "timeout": throw new Error(`job timed out after ${r.seconds} seconds`);
    }
  }

  private post(place: string, text: string, triggerId: string): Promise<string[]> {
    return this.o.target.post(place, text, triggerId);
  }
}

/** The place string the Router uses, from a stored entry's place. */
export const entryPlace = (entry: CronEntry): Place | undefined => {
  const m = /^([a-z]+):(.+)$/.exec(entry.place);
  return m ? { platform: m[1]!, key: m[2]!, title: m[2]! } : undefined;
};
