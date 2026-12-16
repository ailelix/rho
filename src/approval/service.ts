/**
 * The Approvals service: every tool call goes through check(). It evaluates the call, then lets it run,
 * blocks it, asks the owner through the platform (one prompt at a time per place, with a timeout), or asks
 * the approval-role decider in auto mode. Any error blocks the call.
 */
import { sep } from "node:path";
import type { RhoConfig } from "../config/load.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import type { GrantStore } from "../store/db.ts";
import { describeCallForApproval, realish, resolveToolPath, type ToolCall } from "./call.ts";
import type { ApprovalDecider, Decision } from "./decider.ts";
import { evaluate, piCredentialFiles, type PolicyContext } from "./policy.ts";
import { parseRule, preGrantProblem, type Rule } from "../config/rule-syntax.ts";
import type { RuleFile } from "./rules.ts";
import type { ApprovalChoice, ApprovalHandle, ApprovalOut, ApprovalView } from "./view.ts";
import { peerLabel, type PeerRequest } from "../utils/peer.ts";
import type { UndoStore } from "../undo/store.ts";
import { APPROVAL_DETAIL_MAX, type ApprovalDeciderKind, type ApprovalRecordInput } from "../store/approvals.ts";

export const denialMessage = (why: string): string =>
  `Not run: ${why}. rho's approval blocked this call. Do not try to get around it with another tool or command; tell the user what you wanted to do and why.`;

/** Told to the agent when an escalation is skipped because the owner is away; the reply lists it again at the end. */
export const OWNER_AWAY_MESSAGE =
  "The owner is away, so rho skipped this step instead of waiting. Do not retry it or work around it; it will be listed for the owner at the end of the reply.";

export type CheckResult = { allow: true; undoId?: string } | { allow: false; why: string; endRun: boolean; message?: string };
export interface RunInfo {
  out: ApprovalOut | undefined;
  /** The run's id: fresh per run, and what undo records and the skipped list point back to. */
  runId?: string;
  ownerText: string;
  attended: boolean;
  preGrants?: string[];
  sessionId?: string;
  /** An attended run's owner messages so far, when they are not just `ownerText` (a run resumed after a restart, or inherited by a subagent). */
  ownerMessages?: string[];
  /** The session's last owner messages from before this run, for the reviewer. */
  recentOwnerMessages?: string[];
  /** Task/messages delegated by the parent agent to a subagent (never the user's words). */
  delegatedMessages?: string[];
  /** Non-owner context for the run (e.g. a background subagent wake report). */
  nonOwnerContext?: string[];
  /** A message from an external A2A agent that started this run; never the owner's words. */
  peerRequest?: PeerRequest;
  /** Set on a cron task's run (and its subagents): prompts go to the entry's place and wait `cron_timeout_seconds`. */
  cron?: { entry: string };
  /** The run's `runs.max_minutes` clock; paused while a prompt waits for the owner. */
  clock?: { pause(): void; resume(): void };
}
export type AnswerResult = "answered" | "nothing" | "not-offered";

/** A prompt waiting right now, as Activity's pinned list shows it (read-only; no handle). */
export interface PendingApproval {
  id: string;
  place: string;
  tool: string;
  detail: string;
  fullDetail?: string;
  reasons: string[];
  choices: ApprovalChoice[];
  escalated?: string;
  from?: string;
}
export interface ApprovalControl {
  beginRun(place: string, run: RunInfo): void;
  noteOwnerMessage(place: string, text: string): void;
  noteDelegatedMessage?(place: string, text: string): void;
  noteNonOwnerContext?(place: string, text: string): void;
  ownerMessagesOf?(place: string): string[];
  /** What this run skipped because the owner was away, oldest first; empty when nothing was. */
  skippedOf?(place: string): { tool: string; detail: string }[];
  endRun(place: string): void;
  pending(place: string): boolean;
  /** The tool a key's shown prompt asks about, when one is shown. */
  pendingTool?(place: string): string | undefined;
  answer(place: string, choice: ApprovalChoice): Promise<AnswerResult>;
  answerById(id: string, choice: ApprovalChoice): Promise<boolean>;
  clearSession(sessionFile: string): void;
  /** Settles the key's shown prompt with `line`, posts the same view through `out`, and keeps the call waiting. False when nothing is shown. */
  move(key: string, out: ApprovalOut, line: string): Promise<boolean>;
  /** An owner-only yes/no prompt under `key`: queued, timed out and answered like any prompt; true only on "once". */
  confirm(key: string, out: ApprovalOut, view: { tool: string; detail: string; fullDetail?: string; reasons: string[] }, o?: { signal?: AbortSignal; runless?: boolean }): Promise<boolean>;
  /** Whether the place's current run is attended (true when no run is active). */
  attended?(place: string): boolean;
  /** Of `keys` that currently have a prompt shown, the one shown first. */
  oldestPending?(keys: readonly string[]): string | undefined;
}
export interface ApprovalsOptions {
  config: RhoConfig["approval"]; ruleFile: RuleFile; grants: GrantStore; decider: ApprovalDecider;
  workspace: string; home: string; protectedFiles: string[]; rhoPid: number;
  /** The always-ask agent dir (for writes outside skills/, mcp.json, and memory files, plus credential reads) and portable data dir. */
  installPaths: { agentDir: string; dataDir?: string };
  /** Paths under agentDir exempt from the always-ask rule (e.g. MEMORY.md and USER.md). */
  agentExempt?: string[];
  /** Directories under agentDir whose direct unlinked `.md` files are exempt from the always-ask rule (memory notes). */
  agentExemptDirs?: string[];
  /** The owner's own `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and `RHO_CONFIG` in rho's process, when set. */
  ownerVars?: Readonly<Record<string, string>>;
  /** Overrides the computed scratch directories (tests); defaults to `/tmp` plus `$TMPDIR` when set. */
  scratchDirs?: readonly string[];
  /** Overrides `$TMPDIR` (tests); defaults to the process's. */
  tmpDir?: string;
  /** Whether a cron entry named by id/prefix currently has pre-grants (for `cron_edit` checks). */
  cronHasPreGrants?: (idOrPrefix: string) => boolean;
  /** Looks up an existing cron entry by id/prefix (for `cron_edit` job/pre-grant checks). */
  cronEntry?: (idOrPrefix: string) => {
    kind: "task" | "job" | "watch";
    body: string;
    preGrants?: readonly string[];
    gate?: { type: "mcp"; server: string; tool: string; args: Record<string, unknown> } | { type: "script"; script: string };
  } | undefined;
  after?(fn: () => void, ms: number): () => void; log?: Logger; newId?(): string;
  /** Undo records for file writes; absent when rho has no data dir. */
  undo?: UndoStore;
  /** Activity's approval records for calls that needed approval; absent when rho does not keep them. */
  onRecord?: (record: ApprovalRecordInput) => void;
  /** A prompt appeared or settled: Activity's pinned "Waiting for you" changed. */
  onPromptChange?: () => void;
}

const MAX_AUTO_DENIALS = 3;
const NOBODY = "approval is needed and nobody is present to give it";

interface RunState {
  info: RunInfo;
  ownerMessages: string[];
  delegatedMessages: string[];
  nonOwnerContext: string[];
  peerRequest?: PeerRequest;
  denials: number;
  warned: Set<string>;
  /** An escalation timed out: later approvals in this run are skipped, not prompted again. */
  ownerAway: boolean;
  /** The calls skipped for that reason, listed in the run's reply. */
  skipped: { tool: string; detail: string }[];
}
type Signal = ApprovalChoice | "timeout" | "abort";
interface Shown { run?: RunState; view: ApprovalView; resolve(s: Signal): void; handle?: ApprovalHandle; outcome: Promise<string>; settled(line: string): void }
interface Outcome {
  result: CheckResult;
  log: string;
  /** Who settled the call: a policy rule, the approval model, the owner, or nobody (timeout, skip, no prompt). */
  by: ApprovalDeciderKind;
  reason?: string;
}

const deny = (
  why: string,
  log = `denied (${why})`,
  endRun = false,
  by: ApprovalDeciderKind = "none",
  reason?: string,
): Outcome => ({ result: { allow: false, why, endRun }, log, by, ...(reason !== undefined ? { reason } : {}) });
const allow = (log: string, by: ApprovalDeciderKind = "none", reason?: string): Outcome => ({
  result: { allow: true },
  log,
  by,
  ...(reason !== undefined ? { reason } : {}),
});
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Approvals implements ApprovalControl {
  private readonly runs = new Map<string, RunState>();
  private readonly shown = new Map<string, Shown>();
  private readonly byId = new Map<string, string>();
  private readonly tails = new Map<string, Promise<void>>();
  private configRules: { allow: Rule[]; ask: Rule[]; deny: Rule[] };
  private readonly after: (fn: () => void, ms: number) => () => void;
  private readonly log: Logger;
  private readonly newId: () => string;
  private readonly scratchDirs: readonly string[];
  private readonly tmpDir: string | undefined;

  constructor(private readonly o: ApprovalsOptions) {
    this.configRules = { allow: o.config.allow.map(parseRule), ask: o.config.ask.map(parseRule), deny: o.config.deny.map(parseRule) };
    this.after = o.after ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
    this.log = o.log ?? defaultLog;
    this.newId = o.newId ?? (() => crypto.randomUUID());
    // Scratch is decided once, from the paths rho actually runs under, so every check and prompt agrees.
    this.tmpDir = o.tmpDir ?? (process.env.TMPDIR || undefined);
    const dirs = o.scratchDirs ?? ["/tmp", ...(this.tmpDir ? [this.tmpDir] : [])];
    this.scratchDirs = [...new Set(dirs.map((d) => realish(d)))].filter((d) => d !== "/");
  }

  setConfigRules(config: { allow: string[]; ask: string[]; deny: string[] }): void {
    this.configRules = {
      allow: config.allow.map(parseRule),
      ask: config.ask.map(parseRule),
      deny: config.deny.map(parseRule),
    };
  }

  beginRun(place: string, run: RunInfo): void {
    // A run still registered under this key is over: settle its prompt rather than leave it live.
    this.abortOf(place, this.runs.get(place));
    // A cron entry's body is the owner's words: the entry was written for the owner and runs on their behalf.
    const ownerMessages = run.ownerMessages ?? (run.attended || run.ownerText.trim() ? [run.ownerText] : []);
    this.runs.set(place, {
      info: run,
      ownerMessages: [...ownerMessages],
      delegatedMessages: [...(run.delegatedMessages ?? [])],
      nonOwnerContext: [...(run.nonOwnerContext ?? [])],
      ...(run.peerRequest ? { peerRequest: run.peerRequest } : {}),
      denials: 0,
      warned: new Set(),
      ownerAway: false,
      skipped: [],
    });
  }
  noteOwnerMessage(place: string, text: string): void {
    const run = this.runs.get(place);
    if (!run) return;
    run.ownerMessages.push(text);
    // The owner is back: prompts may wait for them again.
    run.ownerAway = false;
  }
  noteDelegatedMessage(place: string, text: string): void { this.runs.get(place)?.delegatedMessages.push(text); }
  noteNonOwnerContext(place: string, text: string): void { this.runs.get(place)?.nonOwnerContext.push(text); }
  ownerMessagesOf(place: string): string[] { return [...(this.runs.get(place)?.ownerMessages ?? [])]; }
  skippedOf(place: string): { tool: string; detail: string }[] { return [...(this.runs.get(place)?.skipped ?? [])]; }
  endRun(place: string): void {
    const run = this.runs.get(place);
    this.runs.delete(place);
    this.abortOf(place, run);
  }
  /** Ends the key's shown prompt when it belongs to `run`; a prompt of another run, or of none (a command's), is left alone. */
  private abortOf(place: string, run: RunState | undefined): void {
    const s = this.shown.get(place);
    if (run !== undefined && s?.run === run) s.resolve("abort");
  }
  pending(place: string): boolean { return this.shown.has(place); }
  /** Every prompt waiting right now, across all places (Activity's pinned list). */
  pendingAll(): PendingApproval[] {
    return [...this.shown.entries()].map(([place, s]) => ({
      id: s.view.id,
      place,
      tool: s.view.tool,
      detail: s.view.detail,
      ...(s.view.fullDetail !== undefined ? { fullDetail: s.view.fullDetail } : {}),
      reasons: [...s.view.reasons],
      choices: [...s.view.choices],
      ...(s.view.escalated !== undefined ? { escalated: s.view.escalated } : {}),
      ...(s.run?.info.cron ? { from: s.run.info.cron.entry } : {}),
    }));
  }
  oldestPending(keys: readonly string[]): string | undefined {
    const wanted = new Set(keys);
    for (const key of this.shown.keys()) {
      if (wanted.has(key)) return key;
    }
    return undefined;
  }
  pendingTool(place: string): string | undefined { return this.shown.get(place)?.view.tool; }
  attended(place: string): boolean { const r = this.runs.get(place); return r === undefined ? true : r.info.attended; }
  clearSession(sessionFile: string): void { this.o.grants.clear(sessionFile); }

  async answer(place: string, choice: ApprovalChoice): Promise<AnswerResult> {
    const s = this.shown.get(place);
    if (!s) return "nothing";
    if (!s.view.choices.includes(choice)) return "not-offered";
    s.resolve(choice);
    return "answered";
  }
  async move(key: string, out: ApprovalOut, line: string): Promise<boolean> {
    const s = this.shown.get(key);
    if (!s?.handle) return false;
    const old = s.handle;
    const fresh = await out.approval(s.view);
    if (this.shown.get(key) !== s) {
      // The prompt ended while the new one was being posted: the old place keeps its real outcome, the new one gets the same.
      const line = await s.outcome;
      await Promise.resolve().then(() => fresh.settle(line)).catch((e) => this.log.warn(`could not settle the prompt: ${errMsg(e)}`, key));
      return false;
    }
    s.handle = fresh;
    await Promise.resolve().then(() => old.settle(line)).catch((e) => this.log.warn(`could not settle the prompt: ${errMsg(e)}`, key));
    return true;
  }
  async answerById(id: string, choice: ApprovalChoice): Promise<boolean> {
    const place = this.byId.get(id);
    const s = place === undefined ? undefined : this.shown.get(place);
    if (!s || s.view.id !== id || !s.view.choices.includes(choice)) return false;
    s.resolve(choice);
    return true;
  }

  async confirm(key: string, out: ApprovalOut, view: { tool: string; detail: string; fullDetail?: string; reasons: string[] }, o: { signal?: AbortSignal; runless?: boolean } = {}): Promise<boolean> {
    // A command's prompt (runless) belongs to no run: no run's end or start touches it.
    const outcome = await this.prompt(key, o.runless ? undefined : this.runs.get(key), out, o, { ...view, alwaysRules: [], choices: ["once", "deny"] });
    return outcome.result.allow;
  }

  async check(place: string, call: ToolCall, o: { sessionFile?: string; signal?: AbortSignal }): Promise<CheckResult> {
    let outcome: Outcome;
    let ran = false;
    let run: RunState | undefined;
    try {
      run = this.runs.get(place);
      const ruleFileRules = this.o.ruleFile.rules();
      const policy: PolicyContext = {
        workspace: this.o.workspace, home: this.o.home, protectedFiles: this.o.protectedFiles, rhoPid: this.o.rhoPid,
        ...(this.o.installPaths.dataDir ? { dataDir: this.o.installPaths.dataDir } : {}),
        agentDir: this.o.installPaths.agentDir,
        agentExempt: this.o.agentExempt ?? [],
        agentExemptDirs: this.o.agentExemptDirs ?? [],
        scratchDirs: this.scratchDirs,
        ...(this.tmpDir ? { tmpDir: this.tmpDir } : {}),
        canUndo: (p: string) => this.o.undo?.canSnapshot(p) ?? false,
        credentialFiles: piCredentialFiles(this.o.installPaths.agentDir),
        ...(this.o.ownerVars ? { ownerVars: this.o.ownerVars } : {}),
        ...(this.o.cronHasPreGrants ? { cronHasPreGrants: this.o.cronHasPreGrants } : {}),
        ...(this.o.cronEntry ? { cronEntry: this.o.cronEntry } : {}),
        rules: {
          allow: [...this.configRules.allow, ...ruleFileRules.allow],
          ask: [...this.configRules.ask, ...ruleFileRules.ask],
          deny: [...this.configRules.deny, ...ruleFileRules.deny],
        },
        grants: [...(o.sessionFile ? this.o.grants.list(o.sessionFile) : []).map(parseRule), ...this.preGrants(run, place)],
      };
      let v = evaluate(call, policy);
      if (v.kind === "run") {
        const allowed = this.withUndo(call, run, { allow: true });
        if (!this.undoMissed(call, allowed)) {
          ran = true;
          return allowed;
        }
        // The policy let an outside-workspace write run because a snapshot seemed possible, but the store could
        // not take one. Review it as it was before undo existed, even if a rule would still allow it separately.
        v = evaluate(call, { ...policy, canUndo: () => false });
        if (v.kind === "run") {
          ran = true;
          return { allow: true };
        }
      }
      outcome = v.kind === "block" ? deny(v.why, `denied (${v.why})`, false, "rule", v.why) : await this.approve(place, run, call, o, v);
    } catch (e) {
      outcome = deny(`approval failed: ${errMsg(e)}`);
    }
    if (!ran) {
      this.log.info(`approval ${call.tool}: ${outcome.log}`, place);
      this.recordCheck(place, run, call, outcome);
    }
    return this.withUndo(call, this.runs.get(place), outcome.result);
  }

  /** Writes Activity's row for one call that needed approval; a call the policy simply allowed is never recorded. */
  private recordCheck(place: string, run: RunState | undefined, call: ToolCall, outcome: Outcome): void {
    if (!this.o.onRecord) return;
    const desc = describeCallForApproval(call);
    this.o.onRecord({
      runId: run?.info.runId ?? null,
      sessionId: run?.info.sessionId ?? null,
      place,
      at: Date.now(),
      tool: call.tool,
      detail: desc.detail.slice(0, APPROVAL_DETAIL_MAX),
      outcome: outcome.log,
      decidedBy: outcome.by,
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    });
  }

  /** Fills a record's after-hash when the tool finished, or drops it when the tool failed. */
  completeUndo(id: string, succeeded: boolean): void {
    this.o.undo?.complete(id, succeeded);
  }

  /** Whether an allowed write got no record although it is outside the workspace and scratch. */
  private undoMissed(call: ToolCall, result: CheckResult): boolean {
    if (!result.allow || result.undoId !== undefined || this.o.undo === undefined) return false;
    const path = this.undoPath(call);
    if (path === undefined) return false;
    const real = realish(path);
    const within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}${sep}`);
    const covered = [...this.scratchDirs, realish(this.o.workspace)].some((d) => within(path, d) || within(real, d));
    return !covered;
  }

  private undoPath(call: ToolCall): string | undefined {
    const raw = typeof call.input.path === "string" ? call.input.path : "";
    if (raw === "" || (call.tool !== "write" && call.tool !== "edit")) return undefined;
    return resolveToolPath(raw, { workspace: this.o.workspace, home: this.o.home });
  }

  /** Takes the undo record a `write` or `edit` was allowed on, and carries its id to the tool result. */
  private withUndo(call: ToolCall, run: RunState | undefined, result: CheckResult): CheckResult {
    if (!result.allow || this.o.undo === undefined) return result;
    const path = this.undoPath(call);
    if (path === undefined) return result;
    const id = this.o.undo.take({
      path,
      ...(run?.info.sessionId ? { sessionId: run.info.sessionId } : {}),
      ...(run?.info.runId ? { runId: run.info.runId } : {}),
    });
    return id === undefined ? result : { ...result, undoId: id };
  }

  /** A call the owner cannot decide on: skipped, listed, and not counted as a denial. */
  private skip(run: RunState, tool: string, detail: string): Outcome {
    run.ownerAway = true;
    run.skipped.push({ tool, detail });
    return {
      result: { allow: false, why: "the owner is away; the step was skipped", endRun: false, message: OWNER_AWAY_MESSAGE },
      log: "skipped (owner away)",
      by: "none",
    };
  }

  /** The run's pre-grants as rules. One that is malformed or too broad is dropped with a warning, not made to deny the whole run. */
  private preGrants(run: RunState | undefined, place: string): Rule[] {
    const out: Rule[] = [];
    for (const g of run?.info.preGrants ?? []) {
      const problem = preGrantProblem(g);
      if (problem !== undefined) {
        if (!run!.warned.has(g)) { run!.warned.add(g); this.log.warn(`dropping the pre-grant ${g}: ${problem}`, place); }
        continue;
      }
      out.push(parseRule(g));
    }
    return out;
  }

  private async approve(
    place: string, run: RunState | undefined, call: ToolCall, o: { sessionFile?: string; signal?: AbortSignal },
    v: { reasons: string[]; onceOnly: boolean; alwaysRules: string[] },
  ): Promise<Outcome> {
    const asks = run?.info.attended || run?.info.cron !== undefined;
    const out = asks ? run?.info.out : undefined;
    const desc = describeCallForApproval(call);
    const base = {
      tool: call.tool,
      detail: desc.detail,
      ...(desc.fullDetail !== undefined ? { fullDetail: desc.fullDetail } : {}),
      reasons: run?.peerRequest
        ? [...v.reasons, `an external A2A agent (${peerLabel(run.peerRequest.from)}) sent this request; it is not the owner`]
        : v.reasons,
      ...(run?.peerRequest ? { peerRequest: run.peerRequest } : {}),
    };
    if (!run) return deny(NOBODY);
    // One timed-out prompt means the owner is away. In ask mode every approval is a prompt, so skip it; in
    // auto mode the decider still judges, and only an escalation it cannot settle is skipped.
    if (out && run.ownerAway && (this.o.config.mode === "ask" || v.onceOnly)) {
      return this.skip(run, call.tool, desc.detail);
    }
    if (!out && (v.onceOnly || this.o.config.mode === "ask")) return deny(NOBODY);
    if (v.onceOnly) return this.prompt(place, run, out as ApprovalOut, o, { ...base, alwaysRules: [], choices: ["once", "deny"] });
    // With no rule to save there is nothing to remember: a session grant stores the same rules as "always".
    const choices: ApprovalChoice[] = v.alwaysRules.length === 0
      ? ["once", "deny"]
      : o.sessionFile ? ["once", "session", "always", "deny"] : ["once", "always", "deny"];
    const view = { ...base, alwaysRules: v.alwaysRules, choices };
    if (this.o.config.mode === "ask") return this.prompt(place, run, out as ApprovalOut, o, view);

    // auto mode
    if (run.denials >= MAX_AUTO_DENIALS) return run.info.attended && out ? this.prompt(place, run, out, o, view) : deny(NOBODY, undefined, true);
    // In an unattended run every answer but APPROVE counts toward the stop, so a dead approval model cannot keep a run going.
    const refused = (why: string, log?: string): Outcome => {
      if (run.info.attended) return deny(why, log);
      run.denials++;
      return deny(why, log, run.denials >= MAX_AUTO_DENIALS);
    };
    let d: Decision;
    try {
      d = await this.o.decider.decide(
        {
          ownerMessages: [...run.ownerMessages],
          ...(run.info.recentOwnerMessages?.length ? { recentOwnerMessages: [...run.info.recentOwnerMessages] } : {}),
          ...(run.delegatedMessages.length ? { delegatedMessages: [...run.delegatedMessages] } : {}),
          ...(run.nonOwnerContext.length ? { nonOwnerContext: [...run.nonOwnerContext] } : {}),
          ...(run.peerRequest ? { peerRequest: run.peerRequest } : {}),
          ...(run.info.sessionId ? { sessionId: run.info.sessionId } : {}),
          tool: call.tool,
          detail: desc.deciderDetail,
          reasons: v.reasons,
          policy: this.o.config.policy,
          workspace: this.o.workspace,
          ...(run.info.runId ? { runId: run.info.runId } : {}),
        },
        o.signal,
      );
    } catch (e) {
      return refused(`approval failed: ${errMsg(e)}`);
    }
    if (d.verdict === "APPROVE") {
      run.denials = 0;
      return allow("approved by the approval model", "model");
    }
    if (d.verdict === "DENY") {
      run.denials++;
      const why = `the approval model denied it${d.reason ? `: ${d.reason}` : ""}`;
      return deny(why, "denied by the approval model", run.denials >= MAX_AUTO_DENIALS && !run.info.attended, "model", d.reason);
    }
    if (!out) {
      // A refused escalation is still listed for the owner at the end of the reply.
      run.skipped.push({ tool: call.tool, detail: desc.detail });
      return refused("the approval model escalated and nobody is present to decide");
    }
    // An escalation is the one question the owner can no longer answer; the decider's approvals still run.
    if (run.ownerAway) return this.skip(run, call.tool, desc.detail);
    this.log.info(`approval ${call.tool}: escalated to the owner`, place);
    return this.prompt(place, run, out, o, { ...view, escalated: d.reason });
  }

  /** Shows the view and waits for the owner, the timeout or the abort; one prompt at a time per place. */
  private async prompt(
    place: string, run: RunState | undefined, out: ApprovalOut, o: { sessionFile?: string; signal?: AbortSignal },
    fields: Omit<ApprovalView, "id">,
  ): Promise<Outcome> {
    const stopped = deny("the run was stopped", "stopped");
    const signal = o.signal;
    if (signal?.aborted) return stopped;

    const prev = this.tails.get(place) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => mine);
    this.tails.set(place, tail);
    void tail.then(() => { if (this.tails.get(place) === tail) this.tails.delete(place); });
    try {
      if (!(await this.waitTurn(prev, signal)) || this.ended(place, run)) return stopped;
      const view: ApprovalView = { id: this.newId(), ...fields };
      let handle;
      try {
        handle = await out.approval(view);
      } catch (e) {
        return deny(`could not ask the user: ${errMsg(e)}`);
      }
      let entry: Shown | undefined; // the shown entry outlives wait(); a move changes its handle
      const settle = (line: string) =>
        Promise.resolve().then(() => (entry?.handle ?? handle).settle(line)).catch((e) => this.log.warn(`could not settle the prompt: ${errMsg(e)}`, place));
      if (this.ended(place, run)) {
        await settle("⏹️ Not run: the run was stopped.");
        return stopped;
      }
      let outcome: Outcome;
      let line: string;
      try {
        const waiting = this.wait(place, view, signal, handle, run);
        entry = this.shown.get(place);
        const choice = await waiting;
        switch (choice) {
          case "once": outcome = allow("allowed once", "owner"); line = "✅ Allowed once."; break;
          case "session":
            for (const r of view.alwaysRules) this.o.grants.add(o.sessionFile!, r);
            outcome = allow("allowed for this session", "owner"); line = "✅ Allowed for this session."; break;
          case "always":
            this.o.ruleFile.append(view.alwaysRules);
            outcome = allow("always allowed", "owner");
            // A compound command can save many rules; the prompt caps its own text, and so does this.
            line = `✅ Always allowed; saved to rules.toml: ${view.alwaysRules.join(", ").slice(0, 400)}`; break;
          case "deny": outcome = deny("the user denied it", "denied by the owner", false, "owner"); line = "🚫 Denied."; break;
          case "timeout":
            if (run) {
              outcome = this.skip(run, view.tool, view.detail);
              line = "⌛ Timed out; skipped, waiting for the owner";
            } else {
              outcome = deny(`no answer within ${this.o.config.timeoutSeconds} seconds`, "timed out");
              line = "⌛ Timed out; not run";
            }
            break;
          default: outcome = stopped; line = "⏹️ Not run: the run was stopped.";
        }
      } catch (e) {
        outcome = deny(`approval failed: ${errMsg(e)}`);
        line = `🚫 Not run: ${(outcome.result as { why: string }).why}`;
      }
      entry?.settled(line);
      await settle(line);
      return outcome;
    } finally {
      release();
    }
  }

  /** A prompt asked within a run ends with it; one asked with no run (a command's) has none to end. */
  private ended(place: string, run: RunState | undefined): boolean {
    return run !== undefined && this.runs.get(place) !== run;
  }

  /** Waits for the previous prompt to settle; false when the signal aborts first. */
  private waitTurn(prev: Promise<void>, signal: AbortSignal | undefined): Promise<boolean> {
    if (!signal) return prev.then(() => true);
    return new Promise<boolean>((resolve) => {
      const onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      void prev.then(() => resolve(!signal.aborted)).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }

  private wait(place: string, view: ApprovalView, signal: AbortSignal | undefined, handle: ApprovalHandle, run: RunState | undefined): Promise<Signal> {
    return new Promise<Signal>((resolve) => {
      let done = false;
      let paused = false;
      let cancel = () => {};
      const onAbort = () => finish("abort");
      const finish = (s: Signal) => {
        if (done) return;
        done = true;
        cancel();
        signal?.removeEventListener("abort", onAbort);
        this.shown.delete(place);
        this.byId.delete(view.id);
        if (paused) {
          paused = false;
          run?.info.clock?.resume();
        }
        this.o.onPromptChange?.();
        resolve(s);
      };
      const waitSeconds = run?.info.cron ? this.o.config.cronTimeoutSeconds : this.o.config.timeoutSeconds;
      cancel = this.after(() => finish("timeout"), waitSeconds * 1000);
      let settled!: (line: string) => void;
      const outcome = new Promise<string>((r) => { settled = r; });
      this.shown.set(place, { ...(run ? { run } : {}), view, resolve: finish, handle, outcome, settled });
      this.byId.set(view.id, place);
      run?.info.clock?.pause();
      paused = true;
      this.o.onPromptChange?.();
      if (signal?.aborted) finish("abort");
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}
