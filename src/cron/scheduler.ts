/**
 * The cron scheduler: one loop over `rho.db`. Each pass asks which entries are due, claims each in the store,
 * then runs it — a task through the Router, a job as a script — and records the outcome.
 * Nothing is kept in memory that a restart would lose; a claim is durable before any work starts.
 */
import { existsSync, rmSync } from "node:fs";
import { repairDanglingToolCalls } from "../engine/session-repair.ts";
import type { Place } from "../gateway/platform.ts";
import { RunInterruptedError } from "../gateway/router-core.ts";
import type { Logger } from "../log.ts";
import { log as defaultLog } from "../log.ts";
import type { RunStore } from "../store/runs.ts";
import { checkScript, resolveScript, runJob } from "./job.ts";
import { isDue, nextAfter } from "./schedule.ts";
import { entryName, SILENT_PLACE, type CronEntry, type CronStore, type CronTrigger } from "./store.ts";
import { runWatchCheck, runWebhookWatchCheck, type WatchGate, type WatchTriage } from "./watch/check.ts";
import type { WatchStore } from "./watch/store.ts";

/** Where a trigger's output goes. The scheduler never posts itself. */
export interface CronTarget {
  /** Posts into a place by its Router id ("discord:dm-1"); returns the message ids posted, or [] when the place is gone. */
  post(place: string, text: string, triggerId: string): Promise<string[]>;
}

export type TaskOutcome = string | { skipped: string };

export interface RunTaskOptions {
  /** True when resuming a cron task cut off by a restart; `trigger.sessionFile` holds its transcript. */
  resume?: boolean;
  /** Called as soon as the task's session file is known so `cron_triggers.session_file` is persisted before the run. */
  onSessionFile?: (file: string) => void;
}

export interface SchedulerWatch {
  store: WatchStore;
  gate: WatchGate;
  triage: WatchTriage;
}

export interface SchedulerOptions {
  store: CronStore;
  /** Runs a task's prompt: a fresh session (or resumed session), the entry's role, the entry's pre-grants, unattended. Returns its reply or a skip note. */
  runTask(entry: CronEntry, trigger: CronTrigger, opts?: RunTaskOptions): Promise<TaskOutcome>;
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
  /** `[runs] auto_resume`: false records a task cut off mid-run as interrupted rather than resuming it. Default true. */
  autoResume?: boolean;
  /** A watch's state and the two steps a check runs. Absent only when cron runs without watch support. */
  watch?: SchedulerWatch;
  /** Activity's rows for job triggers and Watch checks, which run no agent. */
  runs?: RunStore;
}

const DEFAULT_TICK_MS = 30_000;
const MAX_WEBHOOK_WAITING = 20;

export class Scheduler {
  private readonly log: Logger;
  private readonly now: () => Date;
  private readonly everyMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private stopping = false;
  private inflight = new Set<Promise<void>>();
  /** Entry ids being run right now, so one tick cannot start the same entry twice. */
  private readonly running = new Set<string>();

  constructor(private readonly o: SchedulerOptions) {
    this.log = o.log ?? defaultLog;
    this.now = o.now ?? (() => new Date());
    this.everyMs = o.everyMs ?? DEFAULT_TICK_MS;
  }

  /** Recovers leftover triggers (re-firing `claimed`, resuming `running` tasks), then starts the loop. Idempotent. */
  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.stopping = false;
    this.recoverPending();
    this.schedule();
  }

  private recoverPending(): void {
    const webhookEntriesToPump = new Set<string>();
    for (const t of this.o.store.pendingRecovery()) {
      const entry = this.o.store.get(t.entryId);
      if (!entry) {
        this.o.store.finish(t.id, { status: "interrupted", output: "entry deleted" });
        this.cleanupSessionFile(t);
        continue;
      }
      if (entry.schedule.kind === "webhook" && t.status === "claimed") {
        webhookEntriesToPump.add(entry.id);
        continue;
      }
      // A watch check is cheap and its next scheduled check covers the work: it is never resumed.
      if (entry.kind === "watch") {
        this.o.store.finish(t.id, {
          status: "interrupted",
          output: entry.schedule.kind === "webhook" ? "interrupted by a restart" : "interrupted by a restart; the next check covers it",
        });
        this.cleanupSessionFile(t);
        continue;
      }
      const resumes = t.resumeCount ?? 0;
      const silent = entry.place === SILENT_PLACE;
      if (t.status === "claimed") {
        if (resumes >= 1) {
          const output = "interrupted twice; not resumed";
          this.o.store.finish(t.id, { status: "interrupted", output });
          this.o.runs?.markNotResumed({ cronEntryId: entry.id }, output);
          this.cleanupSessionFile(t);
          if (!silent) {
            void this.post(entry.place, `⚠️ cron (${entryName(entry)}): interrupted twice and was not resumed.`, t.id).catch(() => []);
          }
          continue;
        }
        this.o.store.setResumeCount(t.id, resumes + 1);
        this.launch(entry, { ...t, resumeCount: resumes + 1 }, false);
        continue;
      }
      // status === "running"
      if (resumes >= 1) {
        const output = "interrupted twice; not resumed";
        this.o.store.finish(t.id, { status: "interrupted", output });
        this.o.runs?.markNotResumed({ cronEntryId: entry.id }, output);
        this.cleanupSessionFile(t);
        this.log.warn(`cron entry ${entry.id} (${entryName(entry)}) was interrupted twice; not resuming`, "cron");
        if (!silent) {
          void this.post(entry.place, `⚠️ cron (${entryName(entry)}): interrupted twice and was not resumed.`, t.id).catch(() => []);
        }
        continue;
      }
      if (this.o.autoResume === false) {
        const output = "interrupted by a restart; [runs] auto_resume is off";
        this.o.store.finish(t.id, { status: "interrupted", output });
        this.o.runs?.markNotResumed({ cronEntryId: entry.id }, output);
        this.cleanupSessionFile(t);
        this.log.warn(`cron entry ${entry.id} (${entryName(entry)}) was interrupted by a restart; not resuming (auto_resume is off)`, "cron");
        continue;
      }
      if (entry.kind === "task" && t.sessionFile && existsSync(t.sessionFile)) {
        const repaired = repairDanglingToolCalls(t.sessionFile);
        if (repaired > 0) this.log.info(`cron entry ${entry.id}: repaired ${repaired} dangling tool call(s) before resume`, "cron");
        this.o.store.setResumeCount(t.id, resumes + 1);
        if (!silent) {
          void this.post(entry.place, `Resuming cron task "${entryName(entry)}" after restart…`, t.id).catch(() => []);
        }
        this.launch(entry, { ...t, resumeCount: resumes + 1 }, true);
        continue;
      }
      // No resume path (a job, or a task whose session file is gone): rho gives it up, so Activity lists it.
      this.o.store.finish(t.id, { status: "interrupted" });
      this.o.runs?.markNotResumed({ cronEntryId: entry.id }, "interrupted by a restart; not resumed");
      this.cleanupSessionFile(t);
    }
    for (const entryId of webhookEntriesToPump) {
      this.pump(entryId);
    }
  }

  private launch(entry: CronEntry, trigger: CronTrigger, resume: boolean): void {
    this.running.add(entry.id);
    const p = this.execute(entry, trigger, resume)
      .catch((e) => this.log.error(`cron entry ${entry.id} failed to run: ${(e as Error).message}`, "cron"))
      .finally(() => {
        this.running.delete(entry.id);
        if (this.o.store.get(entry.id)?.schedule.kind === "webhook" || this.o.store.waiting(entry.id).length > 0) {
          this.pump(entry.id);
        }
      });
    this.inflight.add(p);
    void p.finally(() => this.inflight.delete(p));
  }

  private pump(entryId: string): void {
    if (this.stopping || this.running.has(entryId)) return;
    const waiting = this.o.store.waiting(entryId);
    if (waiting.length === 0) return;
    const entry = this.o.store.get(entryId);
    if (!entry) {
      for (const t of waiting) {
        this.o.store.finish(t.id, { status: "interrupted", output: "entry deleted" });
        this.cleanupSessionFile(t);
      }
      return;
    }
    this.launch(entry, waiting[0]!, false);
  }

  private cleanupSessionFile(trigger: CronTrigger): void {
    if (!trigger.sessionFile) return;
    try { rmSync(trigger.sessionFile, { force: true }); } catch { /* already gone */ }
    this.o.store.setSessionFile(trigger.id, null);
  }

  /** Stops future ticks immediately without awaiting in-flight runs (used before shutdown aborts active runs). */
  stopTicking(): void {
    this.stopped = true;
    this.stopping = true;
    clearTimeout(this.timer);
    this.timer = undefined;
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
    this.stopping = true;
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
      this.launch(entry, trigger, false);
    }
  }

  /** Queues a webhook trigger with its payload for serial execution, or refuses if missing, paused, or full. */
  enqueueWebhook(
    entryId: string,
    payload: string,
  ): { ok: true; triggerId: string; queued: number } | { ok: false; status: 404 | 409 | 429; error: string } {
    const entry = this.o.store.get(entryId);
    if (!entry || entry.schedule.kind !== "webhook") {
      return { ok: false, status: 404, error: `Webhook cron entry "${entryId}" not found` };
    }
    if (entry.paused) {
      return { ok: false, status: 409, error: "paused" };
    }
    const queued = this.o.store.waiting(entry.id).length;
    const trigger = this.o.store.claimWebhook(entry, this.now(), payload, MAX_WEBHOOK_WAITING);
    if (trigger === "full") {
      return { ok: false, status: 429, error: "webhook queue is full" };
    }
    this.pump(entry.id);
    return { ok: true, triggerId: trigger.id, queued };
  }

  /** Immediately launches a single manual execution of `entryId` without shifting its scheduled `nextAt`. */
  runNow(entryId: string): { ok: true; triggerId: string } | { ok: false; status: number; error: string } {
    const entry = this.o.store.get(entryId);
    if (!entry) return { ok: false, status: 404, error: `Cron entry "${entryId}" not found` };
    if (entry.schedule.kind === "webhook") {
      const trigger = this.o.store.claimWebhook(entry, this.now(), null, MAX_WEBHOOK_WAITING);
      if (trigger === "full") {
        return { ok: false, status: 429, error: "webhook queue is full" };
      }
      this.pump(entry.id);
      return { ok: true, triggerId: trigger.id };
    }
    if (this.running.has(entry.id)) {
      return { ok: false, status: 409, error: `Cron entry "${entryId}" is already running` };
    }
    const trigger = this.o.store.claimNow(entry, this.now());
    this.launch(entry, trigger, false);
    return { ok: true, triggerId: trigger.id };
  }

  private async execute(entry: CronEntry, trigger: CronTrigger, resume = false): Promise<void> {
    this.o.store.finish(trigger.id, { status: "running" });
    // A job trigger and a Watch check run no agent, so the scheduler itself writes their Activity row.
    const activityId = entry.kind === "job" || entry.kind === "watch" ? crypto.randomUUID() : undefined;
    if (activityId) {
      this.o.runs?.start({
        id: activityId,
        kind: entry.kind === "watch" ? "watch" : "job",
        trigger: typeof trigger.payload === "string" ? "webhook" : "cron",
        startedAt: this.now().getTime(),
        place: entry.place,
        cronEntryId: entry.id,
      });
    }
    this.log.info(`cron entry ${entry.id} (${entry.kind}) ${resume ? "resumed" : "started"}`, "cron");
    const silent = entry.place === SILENT_PLACE;
    let trackedFile = trigger.sessionFile;
    const clearTrackedFile = () => {
      if (!trackedFile) return;
      try { rmSync(trackedFile, { force: true }); } catch { /* already gone */ }
      this.o.store.setSessionFile(trigger.id, null);
      trackedFile = undefined;
    };
    try {
      if (entry.kind === "watch") {
        await this.runWatchEntry(entry, trigger, activityId);
        return;
      }
      const outcome = entry.kind === "task"
        ? await this.runTask(entry, trigger, {
            resume,
            onSessionFile: (file) => {
              trackedFile = file;
              this.o.store.setSessionFile(trigger.id, file);
            },
          })
        : await this.runJobEntry(entry, trigger);
      if (activityId) {
        this.o.runs?.finish(activityId, {
          status: "done",
          endedAt: this.now().getTime(),
          ...(typeof outcome === "string" ? { replyHead: outcome.slice(0, 200) } : {}),
        });
      }
      clearTrackedFile();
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
      if (e instanceof RunInterruptedError) {
        this.log.info(`cron entry ${entry.id} interrupted by shutdown; will resume on restart`, "cron");
        return;
      }
      clearTrackedFile();
      const why = e instanceof Error ? e.message : String(e);
      if (activityId) {
        this.o.runs?.finish(activityId, {
          status: "failed",
          endedAt: this.now().getTime(),
          replyHead: why.slice(0, 200),
        });
      }
      this.o.store.finish(trigger.id, { status: "failed", output: why });
      this.log.warn(`cron entry ${entry.id} failed: ${why}`, "cron");
      if (!silent) {
        // A failing entry still tells the owner, unless the failure was that the place is gone.
        await this.post(entry.place, `⚠️ cron: ${why}`, trigger.id).catch(() => []);
      }
    }
  }

  /** A task: the Router runs it and its reply is what gets posted. */
  private async runTask(entry: CronEntry, trigger: CronTrigger, opts?: RunTaskOptions): Promise<TaskOutcome> {
    return this.o.runTask(entry, trigger, opts);
  }

  /** A watch: gate, dedup and triage with no agent; its notices go through the cron post path. */
  private async runWatchEntry(entry: CronEntry, trigger: CronTrigger, activityId?: string): Promise<void> {
    const w = this.o.watch;
    if (!w) {
      this.o.store.finish(trigger.id, { status: "failed", output: "watch support is not configured" });
      return;
    }
    const outcome = entry.schedule.kind === "webhook"
      ? await runWebhookWatchCheck({
          store: w.store,
          entry,
          now: this.now(),
          triage: w.triage,
          payload: trigger.payload ?? "",
          triggerId: trigger.id,
          ...(activityId ? { runId: activityId } : {}),
          log: this.log,
        })
      : await runWatchCheck({
          store: w.store,
          entry,
          now: this.now(),
          gate: w.gate,
          triage: w.triage,
          ...(activityId ? { runId: activityId } : {}),
          log: this.log,
        });
    const ids: string[] = [];
    for (const notice of outcome.notices) {
      ids.push(...await this.post(entry.place, notice, trigger.id).catch(() => []));
    }
    const skipped = "skipped" in outcome ? outcome.skipped : undefined;
    const status = skipped ? "skipped" : outcome.status;
    this.o.store.finish(trigger.id, { status, output: outcome.output, messageIds: ids });
    // A check with nothing new is already recorded by its trigger row; storing it would flood Activity.
    if (activityId) {
      if (outcome.output === "" || skipped) this.o.runs?.remove(activityId);
      else {
        this.o.runs?.finish(activityId, {
          status: outcome.status === "failed" ? "failed" : "done",
          endedAt: this.now().getTime(),
          replyHead: outcome.output.slice(0, 200),
        });
      }
    }
    this.log.info(`cron entry ${entry.id} (watch) ${status}${outcome.notices.length ? `, ${outcome.notices.length} notice(s)` : ""}`, "cron");
  }

  /** A job: silent posts nothing, output posts the text, a failure posts the notice, a timeout says so. */
  private async runJobEntry(entry: CronEntry, trigger: CronTrigger): Promise<TaskOutcome | undefined> {
    const script = resolveScript(entry.body, this.o.dataDir);
    const problem = checkScript(script);
    if (problem) throw new Error(problem);
    const baseEnv = this.o.env ?? process.env;
    const env = entry.schedule.kind === "webhook"
      ? { ...baseEnv, RHO_TRIGGER: typeof trigger.payload === "string" ? "webhook" : "manual" }
      : baseEnv;
    const r = await runJob({
      script,
      workspace: this.o.workspace,
      timeoutSeconds: entry.timeoutSeconds,
      env,
      hiddenEnv: this.o.hiddenEnv,
      ...(entry.schedule.kind === "webhook" ? { stdin: trigger.payload ?? "" } : {}),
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
