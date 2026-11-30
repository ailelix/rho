import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { existsSync, rmSync } from "node:fs";
import type { AnswerResult, ApprovalControl } from "../approval/service.ts";
import type { Agent, OpenAgentUsageContext, RunMessage } from "../engine/agent.ts";
import type { LiveSubagentInfo } from "../engine/extensions.ts";
import { formatMcpReport, type McpStatusSnapshot } from "../mcp/transport.ts";
import type { RhoConfig } from "../config/load.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { parseModelRef, type ModelRef } from "../models/ref.ts";
import type { ResolvedRole } from "../models/roles.ts";
import type { PlanStep, PlanStore, SessionRecord, SessionStore } from "../store/db.ts";
import type { Titler } from "../tui/title.ts";
import type { Reflector } from "../reflect/reflect.ts";
import { shouldReflect } from "../reflect/reflect.ts";
import { asideLine, type Verdict } from "../reflect/verdict.ts";
import { buildView, type RunItem, type RunView } from "../reflect/view.ts";
import { type CommandRegistry, type RouterApi, withIcon } from "./commands.ts";
import { newSessionId, resolveId, shortIds } from "./ids.ts";
import { placeId, type ApprovalChoice, type CommandInfo, type Gateway, type Outgoing, type Place, type StatusView } from "./platform.ts";
import { detailLine, progressLine, type PlanInLine } from "./progress.ts";
import { readSessionHistory, type HistoryEntry } from "../tui/history.ts";
import { renderReply, replyFromMessages, type Reply } from "./reply.ts";
import { SessionSink, type SinkMode } from "./sink.ts";
import { compactCount } from "../utils/visible.ts";
import type { CatalogProvider } from "../models/catalog.ts";

/** How a subagent is opened beyond its role: an install run gets only confined readers, stage, and search tools. */
export interface SubagentOptions {
  install?: { stagingDir: string; stageTool?: ToolDefinition; searchTools?: ToolDefinition[] };
  signal?: AbortSignal;
}

export interface OpenRequest {
  sessionId: string;
  platform: string;
  /** Where cron entries made in this session fire, and the Place given to messageTools: the attached place, else the report place. */
  place(): Place;
  file: string | undefined;
  model: ModelRef;
  sink: Outgoing;
  approvalKey: string;
  /** false for cron tasks: an in-memory session. */
  persist: boolean;
  /** true for the built-in silent memory upkeep run. */
  upkeep?: boolean;
  /** Live usage attribution for calls made by this agent. */
  usageContext?(): OpenAgentUsageContext;
}

export interface RouterOptions {
  store: SessionStore;
  /** Opens a session's agent: its message tools and approval prompts go through `sink`, its tool calls are checked under `approvalKey`. */
  open(r: OpenRequest): Promise<Agent>;
  /** An Outgoing for a place by its Router id, for detached sessions and moves; undefined when the platform cannot post there. */
  outgoingFor(placeId: string): Outgoing | undefined;
  defaultRole: ResolvedRole;
  runs: RhoConfig["runs"];
  sessions: RhoConfig["sessions"];
  commands: CommandRegistry;
  approvals?: ApprovalControl;
  /** Describes images as text for agents whose model cannot see them. */
  describeImages?(images: ImageContent[], o?: { sessionId?: string }): Promise<string>;
  agentSeesImages?(agent: Agent): boolean;
  /** Why a `/model` argument cannot be used (error text), or undefined when it can; checked even with no agent open. */
  checkModel?(ref: string): string | undefined;
  /** The providers' model lists for a picker, refreshed first when stale or forced. */
  models?(o?: { force?: boolean }): Promise<CatalogProvider[]>;
  /** The context window of a model ref, for a session with no open agent; null when unknown. */
  contextWindow?(model: string): number | null;
  /** Names the run's session once, after its first successful run; never delays the reply. */
  titler?: Titler;
  /** The resolved roles, for the subagent tool's role parameter; serve passes resolveRoles' result. */
  roles?: Map<string, ResolvedRole | null>;
  /** The session plans, for the progress line and /session info. */
  plans?: PlanStore;
  /** Names of MCP servers configured in `<agentDir>/mcp.json`, for `/status` before a session opens. */
  configuredMcpNames?: () => string[];
  /**
   * Opens a subagent's agent: the parent's tools minus the subagent tool (no nesting) and the platform's
   * message tools. Absent when no session can spawn one (tests that do not exercise it).
   */
  openSubagent?(r: OpenRequest, parent: SessionState, o?: SubagentOptions): Promise<Agent>;
  now?(): number;
  /** Reviews a run's reply before it is posted; absent when the reflect role is unset. */
  reflect?: {
    reflector: Reflector;
    maxChars: number;
    withheld: readonly string[];
    /**
     * One more prompt in the same session, given the concern, returning the revised text. Because it prompts
     * the agent, the revision is what the session's next turn sees as the last assistant message; a caller
     * that returns text without prompting would post a reply the session never holds.
     */
    revise(agent: Agent, view: RunView, verdict: Verdict, turn: number): Promise<string | undefined>;
  };
  /** Schedules fn after ms; returns a cancel function. Injectable so tests need not wait minutes. */
  after?(fn: () => void, ms: number): () => void;
  log?: Logger;
}

/** One session's run state. Where it is (attached, or where it reports) lives in the store, not here. */
interface SessionState {
  id: string;
  /** The id as the owner sees it: the shortest unique prefix among the stored sessions. */
  short: string;
  /** The session's one Outgoing: its agent's message tools, approval prompts and replies all go through it. */
  sink: SessionSink;
  /** The platform the agent opens on: its session directory and message tools. */
  platform: string;
  /** false for a cron task's session: in memory only, never stored. */
  persist: boolean;
  /** The agent closes once the current run ends, so the next run opens it again (with the new platform's tools). */
  reopenAfterRun: boolean;
  /** /refresh came during a run: reload before the next queued message, or when the run ends. */
  reloadWanted: boolean;
  agent: Agent | undefined;
  chain: Promise<void>;
  pending: number;
  running: boolean;
  /** /stop (or /new, or shutdown) asked to stop the current run. */
  stopRequested: boolean;
  /** rho asked pi to abort the current run (a stop or a limit); pi keeps streaming until it settles. */
  abortRequested: boolean;
  /** Turns taken by the current (or last) run, for /session list and info. */
  turns: number;
  /** Timestamp when the active run started (`undefined` when idle), for `/status`. */
  runStartedAt: number | undefined;
  lastActive: number;
  /** The subagents this session's run has going: their prompts follow it, and /approval answers them. */
  subagents: Set<SessionState>;
  /** Recorded from the current run, so a subagent it starts is attended exactly when it is, with its grants. */
  attended: boolean;
  preGrants: string[] | undefined;
  /** Where a session that is not stored (a cron task) belongs, for the tools its subagents are given. */
  place: Place | undefined;
  /** Non-undefined for a subagent session: its parent, resolved role, short task label, and run mode flags. */
  subagent?: {
    parent: SessionState;
    role: ResolvedRole;
    task: string;
    background: boolean;
    bgStopped: boolean;
  };
  /** Usage attribution metadata for non-persisted / subagent / fallback runs. */
  upkeep?: boolean;
  cronEntryId?: string;
  isSubagent?: boolean;
  isInstall?: boolean;
  parentSessionId?: string;
  roleName?: string;
  usedFallback?: boolean;
}

/** What started a run, for the log: a message on an idle session, /steer on an idle session, input that waited its turn, a cron task, or a parent's tool call. */
type Trigger = "message" | "steer" | "queue" | "cron" | "subagent";

interface RunInput {
  text: string;
  images?: ImageContent[];
  /** The model the agent opens on (unless the session has an override), and the fallback chain. */
  role: ResolvedRole;
  /** false only for a cron task: plan 3's unattended approval rules apply. */
  attended: boolean;
  preGrants?: string[];
  trigger: Trigger;
  /** What the approval run is told the owner said; the prompt text when absent. */
  ownerText?: string;
  /** Emits a succeeded-tool line when `[runs] progress = "detailed"`. */
  onDetail?(line: string): void;
  /** Subagent short id prefix passed through to `detailLine`. */
  subagentShort?: string;
  /** Skip Reflect for internal runs whose output is not posted to the owner (upkeep, subagents). */
  skipReflect?: boolean;
}

interface RunResult {
  rendered: string;
  ok: boolean;
  outcome: string;
  /** The reply's text when the run succeeded. */
  replyText?: string;
  /** The text the agent was prompted with, after any image description. */
  prompted: string;
}

const TYPING_MS = 8000;
/** What the approval run is told when the owner replies to a cron output; the output itself is never shown to it. */
const CRON_REPLY_NOTE = "(The owner is replying to an earlier cron trigger's output, not shown here.)";
/** What the approval run is told when a background subagent's report wakes or steers its parent session. */
const SUBAGENT_WAKE_NOTE = "(Notification from a background subagent, not a direct message from the owner.)";
const UNTITLED = "(untitled)";
const refString = (r: ModelRef) => `${r.provider}/${r.model}${r.level ? `:${r.level}` : ""}`;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** /refresh with nothing loaded: the next message opens the agent, which loads skills and MCP servers then. */
const NOTHING_LOADED = "No session is open here yet; your next message loads the current skills and MCP servers.";

export class Router implements Gateway, RouterApi {
  private readonly sessions = new Map<string, SessionState>();
  /** The throwaway parents of in-flight command subagents (an /install): what /status and the status line count at their place. */
  private readonly commandRuns = new Set<SessionState>();
  private readonly commandAborts = new Map<string, Set<AbortController>>();
  private readonly now: () => number;
  private readonly after: (fn: () => void, ms: number) => () => void;
  private readonly log: Logger;
  private shuttingDown = false;

  constructor(private readonly o: RouterOptions) {
    this.now = o.now ?? Date.now;
    this.after = o.after ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
    this.log = o.log ?? defaultLog;
  }

  private newState(id: string, short: string, platform: string, persist: boolean, follow?: () => SinkMode | undefined): SessionState {
    const state: SessionState = {
      id, short, sink: new SessionSink(() => ({ short: state.short, title: this.o.store.get(id)?.title ?? UNTITLED }), follow), platform, persist, reopenAfterRun: false, reloadWanted: false,
      agent: undefined, chain: Promise.resolve(), pending: 0, running: false, stopRequested: false, abortRequested: false, turns: 0, runStartedAt: undefined,
      lastActive: this.now(), subagents: new Set(), attended: true, preGrants: undefined, place: undefined,
    };
    return state;
  }

  /** The state of a session the Router knows, for serve's tool wiring. */
  sessionState(id: string): SessionState {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`no session ${id}`);
    return s;
  }

  /** The key a command's prompts in a place are asked under: the place's own, whatever session is attached; no run owns it and no move takes it. */
  placeApprovalKey(place: Place): string {
    return `place:${placeId(place)}`;
  }

  /**
   * A subagent for a slash command: there is no parent run, so a transient parent stands in for the place;
   * the subagent's prompts follow `out`, where the command came from.
   */
  runSubagentAt(place: Place, out: Outgoing, task: string, role: string, o?: SubagentOptions): Promise<string> {
    const id = newSessionId();
    const parent = this.newState(id, id.slice(0, 8), place.platform, false, () => ({ kind: "attached", out }));
    parent.place = place;
    this.commandRuns.add(parent);
    // The parent's sink follows a mode and so never types; the command's own out keeps the place showing the run is alive.
    const typing = () => {
      try { out.typing().catch((e) => this.log.debug(`typing failed: ${errMsg(e)}`, this.ctx(parent))); } catch { /* best effort */ }
    };
    typing();
    const typingTimer = setInterval(typing, TYPING_MS);
    return this.runSubagent(parent, task, role, o).finally(() => {
      clearInterval(typingTimer);
      this.commandRuns.delete(parent);
      this.pushStatus(placeId(place));
    });
  }

  /** The subagents of command runs in flight at a place. */
  private commandSubagents(placeKey: string): SessionState[] {
    return [...this.commandRuns].filter((p) => p.place && placeId(p.place) === placeKey).flatMap((p) => this.runningSubagents(p));
  }

  /** Subagents of `s` that are currently executing a run (excludes idle resumable ones). */
  private runningSubagents(s: SessionState): SessionState[] {
    return [...s.subagents].filter((sub) => this.isRunning(sub));
  }

  /** Live (running or idle/resumable) subagents of `sessionId`, for the on-demand prompt section. */
  subagentInfos(sessionId: string): LiveSubagentInfo[] {
    const s = this.sessions.get(sessionId);
    if (!s) return [];
    return [...s.subagents].map((sub) => ({
      short: sub.short,
      running: this.isRunning(sub),
      task: sub.subagent?.task ?? "",
    }));
  }

  private async disposeSubagents(parent: SessionState): Promise<void> {
    const subs = [...parent.subagents];
    parent.subagents.clear();
    for (const sub of subs) {
      this.sessions.delete(sub.id);
      await this.closeAgent(sub);
    }
  }

  /** A subagent starting or ending changes its place's status: the attached session's, or the command's place. */
  private pushParentStatus(parent: SessionState): void {
    if (parent.persist) this.pushSessionStatus(parent);
    else if (this.commandRuns.has(parent) && parent.place) this.pushStatus(placeId(parent.place));
  }

  private stateOf(id: string, platform: string): SessionState {
    let s = this.sessions.get(id);
    if (!s) {
      s = this.newState(id, shortIds(this.o.store.ids()).get(id) ?? id, platform, true);
      this.sessions.set(id, s);
    }
    return s;
  }

  /**
   * The place's attached session, or a new one attached there. Each call keeps the record current: the
   * place's title (a channel can be renamed) and the session's last activity.
   */
  private sessionFor(place: Place): SessionState {
    const { store } = this.o;
    const key = placeId(place);
    const now = this.now();
    const rec = store.attached(key);
    if (rec) {
      store.attach(rec.id, key, place.title);
      store.touch(rec.id, now);
      return this.stateOf(rec.id, rec.platform);
    }
    const id = newSessionId();
    store.create({ id, platform: place.platform, attachedPlace: key, attachedTitle: place.title, reportPlace: key, reportTitle: place.title, now });
    this.refreshShorts();
    return this.stateOf(id, place.platform);
  }

  /** A new id can lengthen the short ids of the sessions it shares a prefix with. */
  private refreshShorts(): void {
    const liveSubs = [...this.sessions.values()].filter((s) => !s.persist && s.subagent).map((s) => s.id);
    const shorts = shortIds([...this.o.store.ids(), ...liveSubs]);
    for (const s of this.sessions.values()) if (s.persist || s.subagent) s.short = shorts.get(s.id) ?? s.short;
  }

  /** Points the session's sink at where it reports, headed; its short and title are read when used. */
  private pointDetached(s: SessionState): void {
    const { store } = this.o;
    const r = store.get(s.id);
    const out = r && this.o.outgoingFor(r.reportPlace);
    if (!out) {
      this.log.warn("no way to post to the report place", this.ctx(s));
      return;
    }
    s.sink.point({ kind: "detached", out });
  }

  /** Points the session's sink at the place it is attached to, by its Router id, for a run that started elsewhere. */
  private pointAttached(s: SessionState, key: string): void {
    const out = this.o.outgoingFor(key);
    if (!out) {
      this.log.warn("no way to post to the attached place", this.ctx(s));
      return;
    }
    s.sink.point({ kind: "attached", out });
  }

  /** The state of the session attached to a place, when it has one in memory. */
  private attachedState(place: Place): SessionState | undefined {
    const rec = this.o.store.attached(placeId(place));
    return rec && this.sessions.get(rec.id);
  }

  /** A stored session's place: the one it is attached to, else the one it reports to. */
  private placeOf(id: string): Place {
    const r = this.o.store.get(id);
    if (!r) throw new Error(`session ${id} is not stored`);
    const [key, title] = r.attachedPlace ? [r.attachedPlace, r.attachedTitle ?? r.reportTitle] : [r.reportPlace, r.reportTitle];
    const i = key.indexOf(":");
    return { platform: key.slice(0, i), key: key.slice(i + 1), title };
  }

  /** What a session's log lines carry: its place, or for a session never stored (a cron task) its short id. */
  private ctx(s: SessionState): string {
    const r = this.o.store.get(s.id);
    return r ? (r.attachedPlace ?? r.reportPlace) : s.short;
  }

  private ownerSessionId(s: SessionState): string | undefined {
    return s.persist ? s.id : s.parentSessionId;
  }

  private usageContextFor(s: SessionState): OpenAgentUsageContext {
    const sid = this.ownerSessionId(s);
    if (s.isInstall) {
      return {
        source: "install",
        ...(sid ? { sessionId: sid } : {}),
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        role: s.roleName ?? "default",
      };
    }
    if (s.isSubagent) {
      return {
        source: "subagent",
        ...(sid ? { sessionId: sid } : {}),
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        ...(s.roleName ? { role: s.roleName } : {}),
      };
    }
    if (s.upkeep) {
      return {
        source: "upkeep",
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        role: s.roleName ?? "memory",
      };
    }
    if (!s.persist) {
      return {
        source: "cron",
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        role: s.roleName ?? "cron",
      };
    }
    const rec = this.o.store.get(s.id);
    const role = rec?.modelOverride && !s.usedFallback ? undefined : "default";
    return {
      source: rec?.attachedPlace ? "attached" : "detached",
      sessionId: s.id,
      ...(role ? { role } : {}),
    };
  }

  private request(s: SessionState, place: () => Place, file: string | undefined, model: ModelRef, upkeep?: boolean): OpenRequest {
    return {
      sessionId: s.id,
      platform: s.platform,
      place,
      file,
      model,
      sink: s.sink,
      approvalKey: s.id,
      persist: s.persist,
      usageContext: () => this.usageContextFor(s),
      ...(upkeep ? { upkeep: true } : {}),
    };
  }

  commandList(): CommandInfo[] {
    return this.o.commands.list().map(({ name, description, usage }) => ({ name, description, usage }));
  }

  complete(text: string): { value: string; label: string }[] {
    // A command's complete() reads a trailing space as "the next word starts here"; running a command trims it.
    const m = this.o.commands.match(text, { keepTrailing: true });
    return m?.command.complete?.(m.args, this) ?? [];
  }

  async models(o?: { force?: boolean }): Promise<CatalogProvider[]> {
    return (await this.o.models?.(o)) ?? [];
  }

  async answerApproval(id: string, choice: ApprovalChoice): Promise<boolean> {
    return (await this.o.approvals?.answerById(id, choice)) ?? false;
  }

  /**
   * A run nobody is watching: a cron task. It gets its own session, in memory only, opened for this trigger and
   * disposed afterwards, so it never shares the place's agent, chain, approval run or session file with the owner's
   * conversation. Its sink has no mode, so nothing but the returned reply leaves it; `attended: false` applies
   * plan 3's unattended approval rules, plus the entry's pre-grants.
   */
  async unattended(place: Place, text: string, preGrants: string[], role: ResolvedRole, o?: { upkeep?: boolean; cronEntryId?: string; roleName?: string }): Promise<string> {
    const id = newSessionId();
    const s = this.newState(id, shortIds([...this.o.store.ids(), id]).get(id)!, place.platform, false);
    s.place = place;
    s.upkeep = Boolean(o?.upkeep);
    s.cronEntryId = o?.cronEntryId;
    s.roleName = o?.roleName ?? (o?.upkeep ? "memory" : "cron");
    this.sessions.set(id, s);
    s.running = true;
    try {
      s.agent = await this.o.open(this.request(s, () => place, undefined, role.primary, o?.upkeep));
      const run = this.runLoop(s, { text, role, attended: false, preGrants, trigger: "cron", ...(o?.upkeep ? { skipReflect: true } : {}) });
      s.chain = run.then(() => {}, () => {});
      return (await run).rendered;
    } finally {
      s.running = false;
      await this.disposeSubagents(s);
      this.sessions.delete(id);
      await this.closeAgent(s);
    }
  }

  /**
   * A subagent's run: a session in memory only, on the named role, through the same run loop. Its approvals
   * follow the parent — the parent's sink shows its prompts, and it is attended exactly when the parent's run
   * is. Persisted parent sessions keep their subagents alive until parent idle disposal so `subagent_send` can
   * continue them; install, command, and cron subagents are disposed when they finish.
   */
  async runSubagent(parent: SessionState, task: string, role: string, o?: SubagentOptions): Promise<string> {
    const started = await this.launchSubagent(parent, task, role, false, o);
    return started.done;
  }

  /** Tool-facing `subagent(task, role?, background?)`: foreground waits and labels with short id; background returns immediately. */
  async spawnSubagent(parent: SessionState, task: string, role: string, background = false): Promise<string> {
    if (background && !parent.persist) {
      throw new Error("Background subagents are not available in cron tasks; run without background: true.");
    }
    const started = await this.launchSubagent(parent, task, role, background);
    if (background) {
      return `Started background subagent ${started.short} (role: ${role}). Use subagent_send to message it; its report will arrive when it finishes.`;
    }
    const reply = await started.done;
    return `[subagent ${started.short}]\n${reply}`;
  }

  /** Tool-facing `subagent_send(id, message, background?)`: steers a running subagent or continues an idle one. */
  async sendToSubagent(parent: SessionState, id: string, message: string, background = false): Promise<string> {
    const subs = [...parent.subagents];
    if (subs.length === 0) throw new Error(`No subagent "${id}" in this session.`);
    const match = resolveId(id, subs.map((x) => x.id));
    if ("error" in match) throw new Error(match.error.replace(/session/g, "subagent"));
    const sub = subs.find((x) => x.id === match.id)!;
    if (!sub.subagent) throw new Error(`Subagent "${id}" is no longer available.`);
    if (background && !parent.persist) {
      throw new Error("Background subagents are not available in cron tasks; run without background: true.");
    }

    if (this.isRunning(sub)) {
      if (sub.agent && this.steerable(sub, sub.agent) && (await this.trySteer(sub, sub.agent, message))) {
        this.o.approvals?.noteOwnerMessage(sub.id, message);
        return `Steered subagent ${sub.short}.`;
      }
      const queued = this.enqueueSubagentTurn(parent, sub, message, true);
      void queued.catch((e) => this.log.error(`queued subagent turn failed: ${errMsg(e)}`, this.ctx(sub)));
      return `Queued for subagent ${sub.short}.`;
    }

    const cont = this.enqueueSubagentTurn(parent, sub, message, background);
    if (background) {
      void cont.catch((e) => this.log.error(`background subagent continuation failed: ${errMsg(e)}`, this.ctx(sub)));
      return `Started background continuation for subagent ${sub.short}.`;
    }
    const reply = await cont;
    return `[subagent ${sub.short}]\n${reply}`;
  }

  private async launchSubagent(
    parent: SessionState,
    task: string,
    role: string,
    background: boolean,
    o?: SubagentOptions,
  ): Promise<{ short: string; done: Promise<string> }> {
    if (!this.o.openSubagent) throw new Error("subagents are not available in this session.");
    const resolved = this.o.roles?.get(role);
    if (!resolved) throw new Error(`No role "${role}".`);
    if (o?.signal?.aborted) throw new Error("The install was stopped.");

    const id = newSessionId();
    const keepable = parent.persist && !o?.install && !this.commandRuns.has(parent);
    const liveSubs = [...this.sessions.values()].filter((x) => !x.persist && x.subagent).map((x) => x.id);
    const short = shortIds([...this.o.store.ids(), ...liveSubs, id]).get(id)!;
    // Its sink follows the parent's mode live, so its prompts go wherever the parent's do, labelled with it.
    const s = this.newState(id, short, parent.platform, false, () => parent.sink.mode);
    s.isSubagent = !o?.install;
    s.isInstall = Boolean(o?.install);
    s.roleName = role;
    s.cronEntryId = parent.cronEntryId;
    s.parentSessionId = this.ownerSessionId(parent);
    if (keepable) {
      const label = task.replace(/\s+/g, " ").trim();
      s.subagent = {
        parent,
        role: resolved,
        task: label.length > 80 ? `${label.slice(0, 79)}…` : label,
        background,
        bgStopped: false,
      };
    }
    this.sessions.set(id, s);
    parent.subagents.add(s);
    this.refreshShorts();

    const runTurn = async (): Promise<string> => {
      try {
        return await this.runSubagentTurn(parent, s, task, resolved, background, o);
      } finally {
        if (!keepable) {
          parent.subagents.delete(s);
          this.sessions.delete(id);
          await this.closeAgent(s);
        }
      }
    };

    const done = runTurn();
    s.chain = done.then(() => {}, () => {});
    if (background) {
      void done.catch((e) => this.log.error(`background subagent failed: ${errMsg(e)}`, this.ctx(s)));
    }
    return { short: s.short, done };
  }

  private enqueueSubagentTurn(parent: SessionState, sub: SessionState, message: string, background: boolean): Promise<string> {
    sub.pending++;
    const role = sub.subagent!.role;
    const p = sub.chain
      .then(() => this.runSubagentTurn(parent, sub, message, role, background))
      .finally(() => {
        sub.pending--;
        this.pushParentStatus(parent);
      });
    sub.chain = p.then(() => {}, () => {});
    return p;
  }

  private async runSubagentTurn(
    parent: SessionState,
    s: SessionState,
    text: string,
    resolved: ResolvedRole,
    background: boolean,
    o?: SubagentOptions,
  ): Promise<string> {
    if (s.subagent) {
      s.subagent.background = background;
      s.subagent.bgStopped = false;
    }
    s.running = true;
    this.pushParentStatus(parent);
    const stopWatch = setInterval(() => {
      const parentStopped = parent.stopRequested || (!background && parent.abortRequested);
      if ((parentStopped || o?.signal?.aborted) && !s.abortRequested) {
        if (background) s.subagent!.bgStopped = true;
        s.stopRequested = true;
        s.abortRequested = true;
        void s.agent?.abort();
      }
    }, 50);
    const onSignalAbort = () => {
      if (!s.abortRequested) {
        s.stopRequested = true;
        s.abortRequested = true;
        void s.agent?.abort();
      }
    };
    o?.signal?.addEventListener("abort", onSignalAbort, { once: true });
    let result: RunResult | undefined;
    let thrown: unknown;
    try {
      if (o?.signal?.aborted) throw new Error("The install was stopped.");
      if (!s.agent) {
        s.agent = await this.o.openSubagent!(
          this.request(s, () => (parent.persist ? this.placeOf(parent.id) : parent.place!), undefined, resolved.primary),
          parent,
          o,
        );
      }
      result = await this.runLoop(s, {
        text,
        role: resolved,
        attended: parent.attended,
        ...(parent.preGrants ? { preGrants: parent.preGrants } : {}),
        trigger: "subagent",
        subagentShort: s.short,
        skipReflect: true,
        onDetail: (line) => {
          const m = parent.sink.mode;
          if (m?.kind !== "attached") return;
          // Once a persisted parent's own run ended, Discord has already closed its progress message; TUI keeps appending dim lines.
          if (parent.persist && !parent.running && parent.platform !== "tui") return;
          void m.out.detail?.(line).catch((e) => this.log.warn(`detail progress failed: ${errMsg(e)}`, this.ctx(s)));
        },
      });
      return result.rendered;
    } catch (e) {
      thrown = e;
      throw e;
    } finally {
      o?.signal?.removeEventListener("abort", onSignalAbort);
      clearInterval(stopWatch);
      s.running = false;
      this.pushParentStatus(parent);
      if (background && !this.shuttingDown && !s.subagent?.bgStopped) {
        await this.notifyParentOfSubagent(parent, s, result, thrown);
      }
    }
  }

  private async notifyParentOfSubagent(
    parent: SessionState,
    sub: SessionState,
    result: RunResult | undefined,
    thrown: unknown,
  ): Promise<void> {
    if (!parent.persist) return;
    const msg = thrown !== undefined
      ? `[Subagent ${sub.short} failed]\n⚠️ ${errMsg(thrown)}`
      : `[Subagent ${sub.short} finished (${result?.outcome ?? "done"})]\n${result?.rendered ?? ""}`;
    const note = `${SUBAGENT_WAKE_NOTE}\n\n${msg}`;
    if (parent.agent && this.steerable(parent, parent.agent)) {
      if (await this.trySteer(parent, parent.agent, msg)) {
        this.o.approvals?.noteOwnerMessage(parent.id, note);
        return;
      }
    }
    const place = this.placeOf(parent.id);
    const out = this.o.outgoingFor(placeId(place)) ?? parent.sink;
    parent.lastActive = this.now();
    this.enqueue(parent, place, out, msg, undefined, "subagent", note);
  }

  async message(place: Place, out: Outgoing, text: string, images?: ImageContent[], quoted?: string): Promise<void> {
    const m = this.o.commands.match(text);
    if (m) {
      const key = placeId(place);
      this.log.info(`command /${m.command.name}`, key);
      const ctrl = m.command.name === "stop" ? undefined : new AbortController();
      let set: Set<AbortController> | undefined;
      if (ctrl) {
        set = this.commandAborts.get(key) ?? new Set();
        set.add(ctrl);
        this.commandAborts.set(key, set);
      }
      try {
        const r = await m.command.run({ place, out, args: m.args, router: this, ...(ctrl ? { signal: ctrl.signal } : {}) });
        if (r) await out.reply(withIcon(m.command.icon, r));
      } catch (e) {
        await out.reply(renderReply({ kind: "error", message: errMsg(e) }));
      } finally {
        if (ctrl && set) {
          set.delete(ctrl);
          if (set.size === 0) this.commandAborts.delete(key);
        }
      }
      this.pushStatus(key);
      return;
    }
    const s = this.sessionFor(place);
    s.lastActive = this.now();
    // A reply to a cron output carries that output into this run as quoted context. The approval run is told only
    // the owner's own words, plus a fixed line: cron output is a page or a script's stdout, never the owner's voice.
    let ownerText = text;
    if (quoted) {
      ownerText = `${text}\n\n${CRON_REPLY_NOTE}`;
      text = `[Earlier output from a cron trigger]\n${quoted}\n\n${text}`;
    }
    if (!s.agent?.isStreaming) {
      // While a run is between its last turn and its reply (reflect holds that window open), the message waits:
      // say so, rather than leaving the owner with silence for the length of a review.
      const waiting = s.pending > 0 || s.running;
      this.enqueue(s, place, out, text, images, waiting ? "queue" : "message", ownerText);
      if (waiting) await out.ack("queued");
      return;
    }
    let why = "busy_input = queue";
    if (this.o.runs.busyInput === "steer") {
      why = "the run is being stopped";
      if (this.steerable(s, s.agent)) {
        const agent = s.agent;
        const p = await this.prepare(s, agent, text, images);
        // The run may have ended or been stopped while the vision model was describing; steering then would lose the message.
        if (this.steerable(s, agent) && (await this.trySteer(s, agent, p.text, p.images))) {
          this.log.info("steered into the running run", placeId(place));
          this.o.approvals?.noteOwnerMessage(s.id, ownerText);
          await out.ack("steered");
          return;
        }
        why = this.steerable(s, agent) ? "pi refused the steer" : s.abortRequested ? "the run is being stopped" : "the run ended meanwhile";
        ({ text, images } = p);
      }
    }
    this.log.info(`queued as the next run (${why})`, placeId(place));
    this.enqueue(s, place, out, text, images, "queue", ownerText);
    await out.ack("queued");
  }

  /**
   * Whether input can still join the session's running run. A run rho asked to abort keeps streaming until
   * pi settles, and pi's abort() keeps its steering queue for the next run, so such input becomes a new run.
   */
  private steerable(s: SessionState, agent: Agent): boolean {
    return s.agent === agent && agent.isStreaming && !s.abortRequested;
  }

  /** Steers the running run; false when pi refuses (for example an extension command), so the caller queues instead. */
  private async trySteer(s: SessionState, agent: Agent, text: string, images?: ImageContent[]): Promise<boolean> {
    try {
      await agent.steer(text, images);
      return true;
    } catch (e) {
      this.log.warn(`steer refused, queueing instead: ${errMsg(e)}`, this.ctx(s));
      return false;
    }
  }

  /** For an agent that cannot see images: describe them, append the description to the text, drop the images. */
  private async prepare(s: SessionState, agent: Agent, text: string, images?: ImageContent[]): Promise<{ text: string; images?: ImageContent[] }> {
    const { describeImages, agentSeesImages } = this.o;
    if (!images?.length || !describeImages || !agentSeesImages || agentSeesImages(agent)) return { text, images };
    const sid = this.ownerSessionId(s);
    let note: string;
    try {
      note = await describeImages(images, sid ? { sessionId: sid } : undefined);
    } catch (e) {
      this.log.warn(`image description failed: ${errMsg(e)}`, this.ctx(s));
      note = `[Images could not be described: ${errMsg(e)}]`;
    }
    return { text: text ? `${text}\n\n${note}` : note };
  }

  private enqueue(s: SessionState, place: Place, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string): void {
    s.pending++;
    s.chain = s.chain
      .then(async () => { await this.reloadIfWanted(s); await this.run(s, placeId(place), out, text, images, trigger, ownerText); })
      .catch((e) => this.log.error(`run crashed: ${errMsg(e)}`, this.ctx(s)))
      .finally(() => {
        s.pending--;
        this.pushSessionStatus(s);
      });
  }

  async whenIdle(place: Place): Promise<void> {
    const s = this.attachedState(place);
    if (!s) return;
    for (;;) {
      const c = s.chain;
      await c;
      if (s.chain === c) return;
    }
  }

  /**
   * An owner's run: while the session is attached there, the sink points at the place whose message started it, and the run's typing, reply,
   * progress finish, session file, title and compaction go through or onto the session.
   */
  private async run(s: SessionState, placeKey: string, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string): Promise<void> {
    if (this.shuttingDown) return;
    const { sink } = s;
    // Only while the session is still attached to the place whose message started this run does the sink point
    // at that place's out. A session offloaded since stays pointed at its report place, and one loaded into
    // another place since runs attached there.
    const attachedPlace = this.o.store.get(s.id)?.attachedPlace;
    if (attachedPlace === placeKey) sink.point({ kind: "attached", out });
    else if (attachedPlace) this.pointAttached(s, attachedPlace);
    else this.pointDetached(s);
    s.running = true;
    this.pushSessionStatus(s);
    const ctx = this.ctx(s);
    const sendFailed = (what: string) => (e: unknown) => this.log.warn(`${what} failed: ${errMsg(e)}`, ctx);
    const typing = () => {
      // Typing is best effort and repeats every few seconds, so its failures are only debug lines.
      try { sink.typing().catch((e) => this.log.debug(`typing failed: ${errMsg(e)}`, ctx)); } catch { /* best effort */ }
    };
    typing();
    const typingTimer = setInterval(typing, TYPING_MS);
    try {
      const r = await this.runLoop(s, {
        text, role: this.o.defaultRole, attended: true, trigger,
        onDetail: (line) => { void sink.detail?.(line).catch(sendFailed("detail progress")); },
        ...(images ? { images } : {}), ...(ownerText === undefined ? {} : { ownerText }),
      });
      // A run stopped by /stop (or /new) ends silently: the command itself replies.
      const stoppedByRequest = r.outcome === "aborted" && s.stopRequested;
      if (!this.shuttingDown && !stoppedByRequest) await sink.reply(r.rendered);
      await sink.finishProgress(r.ok).catch(sendFailed("progress finish"));
      const agent = s.agent;
      if (agent?.sessionFile) this.o.store.setFile(s.id, agent.sessionFile);
      if (r.replyText !== undefined) this.nameSession(s, r.prompted, r.replyText);
      const tokens = agent?.contextTokens() ?? null;
      const { compactAtTokens } = this.o.sessions;
      if (agent && compactAtTokens > 0 && tokens !== null && tokens > compactAtTokens) {
        await agent.compact().catch((e) => this.log.warn(`compact failed: ${errMsg(e)}`, ctx));
      }
    } catch (e) {
      this.log.error(`run failed: ${errMsg(e)}`, ctx);
      try {
        await sink.reply(renderReply({ kind: "error", message: errMsg(e) }));
        await sink.finishProgress(false);
      } catch (e2) {
        this.log.error(`could not report run failure: ${errMsg(e2)}`, ctx);
      }
    } finally {
      clearInterval(typingTimer);
      s.running = false;
      s.lastActive = this.now();
    }
    if (s.reopenAfterRun) {
      s.reopenAfterRun = false;
      await this.closeAgent(s);
    }
  }

  /**
   * The one run loop every session's run goes through: the approval run, the turn and minute limits, the
   * fallback over the role's chain, and reflect. It renders the result; the caller decides where it goes.
   */
  private async runLoop(s: SessionState, o: RunInput): Promise<RunResult> {
    const ctx = this.ctx(s);
    const started = this.now();
    s.runStartedAt = started;
    this.log.info(`run start (trigger: ${o.trigger})`, ctx);
    s.stopRequested = false;
    s.abortRequested = false;
    s.turns = 0;
    s.attended = o.attended;
    s.preGrants = o.preGrants;
    const { sink } = s;
    const ownerSid = this.ownerSessionId(s);
    this.o.approvals?.beginRun(s.id, {
      out: sink, ownerText: o.ownerText ?? o.text, attended: o.attended, ...(o.preGrants?.length ? { preGrants: o.preGrants } : {}), ...(ownerSid ? { sessionId: ownerSid } : {}),
    });
    const { runs, store } = this.o;
    const sendFailed = (what: string) => (e: unknown) => this.log.warn(`${what} failed: ${errMsg(e)}`, ctx);
    let cancelLimit: (() => void) | undefined;
    let turns = 0;
    let outcome = "failed";
    try {
      if (!s.agent) {
        const rec = store.get(s.id);
        const file = rec?.file && existsSync(rec.file) ? rec.file : undefined;
        const model = rec?.modelOverride ? parseModelRef(rec.modelOverride) : o.role.primary;
        s.agent = await this.o.open(this.request(s, () => this.placeOf(s.id), file, model));
        if (s.persist && s.agent.sessionFile) this.o.store.setFile(s.id, s.agent.sessionFile);
        if (s.persist && s.agent.waitForMcp) {
          const report = formatMcpReport(await s.agent.waitForMcp(10_000));
          if (report) await sink.notice(report).catch(sendFailed("mcp status report"));
        }
      }
      const agent = s.agent;
      const { text, images } = await this.prepare(s, agent, o.text, o.images);

      let limitNote: string | undefined;
      let lastTool = "";
      let lastArgs: unknown;
      const transcript: RunItem[] = [];
      const events = {
        onToolStart: (tool: string, args: unknown) => { lastTool = tool; lastArgs = args; transcript.push({ tool, args }); },
        onToolEnd: (tool: string, args: unknown, result: string, isError?: boolean) => {
          // The reflect view pairs a call with its result; a call whose result never came stays resultless.
          const last = [...transcript].reverse().find((i) => i.tool === tool && i.result === undefined);
          if (last) last.result = result;
          else transcript.push({ tool, args, result });
          if (o.onDetail && runs.progress === "detailed" && !isError) o.onDetail(detailLine(tool, args, o.subagentShort));
        },
      };
      let turnBase = 0;
      // The run's assistant messages, as pi reported them; never a slice of the context, which pi may compact mid-run.
      const said: RunMessage[] = [];
      const promptOnce = async (t: string, imgs?: ImageContent[]) => {
        const r = await agent.prompt(t, imgs, {
          ...events,
          onTurnEnd: (n) => {
            turns = turnBase + n;
            s.turns = turns;
            this.pushSessionStatus(s);
            if (runs.maxTurns > 0 && turns >= runs.maxTurns && !limitNote) {
              limitNote = `⏹️ Stopped: reached ${runs.maxTurns} turns.`;
              s.abortRequested = true;
              void agent.abort();
            }
            if (runs.progressEvery > 0 && turns % runs.progressEvery === 0) {
              sink.progress(progressLine(turns, runs.maxTurns, lastTool, lastArgs, this.planInLine(s))).catch(sendFailed("progress update"));
            }
          },
        });
        said.push(...r.assistantMessages);
        turnBase = turns;
      };
      if (runs.maxMinutes > 0) {
        cancelLimit = this.after(() => {
          limitNote ??= `⏹️ Stopped: reached ${runs.maxMinutes} minutes.`;
          s.abortRequested = true;
          void agent.abort();
        }, runs.maxMinutes * 60_000);
      }

      let reply: Reply = { kind: "aborted" };
      let usedFallback = false;
      if (!s.stopRequested) {
        await promptOnce(text, images);
        reply = replyFromMessages(said);
        const chain = o.role.fallback;
        for (let i = 0; reply.kind === "error" && !limitNote && i < chain.length; i++) {
          if (s.stopRequested) { reply = { kind: "aborted" }; break; }
          const next = chain[i]!;
          try {
            await agent.setModel(next);
          } catch (e) {
            // An unusable fallback (no key, say) is skipped; the notice keeps the last real model error.
            this.log.warn(`fallback ${refString(next)} skipped: ${errMsg(e)}`, ctx);
            continue;
          }
          usedFallback = true;
          s.usedFallback = true;
          await promptOnce(`The previous model failed (${reply.message}). Continue the task.`);
          reply = replyFromMessages(said);
        }
      }
      if (usedFallback) {
        // The fallback is for this run only; later runs start on the session's own model.
        s.usedFallback = false;
        const override = store.get(s.id)?.modelOverride;
        await agent.setModel(override ? parseModelRef(override) : o.role.primary)
          .catch((e) => this.log.warn(`could not restore model: ${errMsg(e)}`, ctx));
      }

      // Reflect: a second model reads the run and may force one revision, before anything is posted.
      let aside: string | undefined;
      if (reply.kind === "text" && this.o.reflect && !o.skipReflect && !limitNote && !s.stopRequested) {
        const decided = await this.review(ctx, agent, text, reply.text, transcript, turns, this.o.reflect, ownerSid);
        if (decided) {
          aside = decided.aside;
          // An empty revision is no revision: a model that answers with nothing must not blank the reply.
          if (decided.revised) reply = { kind: "text", text: decided.revised };
        }
      }

      let rendered: string;
      if (limitNote) {
        // pi ends an aborted run with an empty aborted message; show the last message that has text.
        const msgs = said.map((m) => ({ ...m, stopReason: undefined }));
        let partial: Reply = { kind: "empty" };
        for (let i = msgs.length - 1; i >= 0; i--) {
          const r = replyFromMessages([msgs[i]!]);
          if (r.kind === "text") { partial = r; break; }
        }
        rendered = renderReply(partial, limitNote);
      } else {
        rendered = renderReply(reply);
        if (aside) rendered = `${rendered}\n\n${aside}`;
      }
      const ok = reply.kind === "text" && !limitNote;
      outcome = limitNote ? "limit" : reply.kind;
      return { rendered, ok, outcome, prompted: text, ...(ok && reply.kind === "text" ? { replyText: reply.text } : {}) };
    } finally {
      s.usedFallback = false;
      s.runStartedAt = undefined;
      this.o.approvals?.endRun(s.id);
      cancelLimit?.();
      this.log.info(`run end: ${turns} turns, ${outcome}, ${this.now() - started} ms`, ctx);
    }
  }

  /**
   * Reviews one run's reply. Returns the aside to post and, when the reviewer forced it, the revised text.
   * A reviewer that throws or a revision that fails leaves the reply as the agent wrote it.
   */
  private async review(
    ctx: string, agent: Agent, ownerText: string, reply: string, transcript: RunItem[], turns: number,
    cfg: NonNullable<RouterOptions["reflect"]>,
    sessionId?: string,
  ): Promise<{ aside?: string; revised?: string } | undefined> {
    if (!shouldReflect({ reply, toolCalls: transcript.length, failed: false, stopped: false })) return undefined;
    try {
      const view = buildView({
        ownerText, reply, items: transcript, turns, maxChars: cfg.maxChars, withheld: cfg.withheld,
      });
      const verdict = await cfg.reflector.review(view, undefined, sessionId ? { sessionId } : undefined);
      // A debug line per review, so an operator can see reflect is running at all (the info lines are for
      // the kinds that change the reply).
      this.log.debug(`reflect ${verdict.kind}${"note" in verdict ? `: ${verdict.note}` : ""}`, ctx);
      const aside = asideLine(verdict);
      if (verdict.kind !== "concern" && verdict.kind !== "blocker") return { ...(aside ? { aside } : {}) };
      this.log.info(`reflect ${verdict.kind}: ${verdict.note}`, ctx);
      const revised = await cfg.revise(agent, view, verdict, turns);
      return { ...(aside ? { aside } : {}), ...(revised ? { revised } : {}) };
    } catch (e) {
      this.log.warn(`reflect failed, posting the reply as written: ${errMsg(e)}`, ctx);
      return undefined;
    }
  }

  /**
   * Asks the title role for the session's name, once per session. It runs on the session's chain, so it
   * never delays the reply and never overlaps the next run, and any failure only logs.
   */
  private nameSession(s: SessionState, ownerText: string, reply: string): void {
    const { titler, store } = this.o;
    if (!titler || store.get(s.id)?.title != null) return;
    const ctx = this.ctx(s);
    s.chain = s.chain.then(async () => {
      const title = await titler.title({ ownerText, reply }, undefined, { sessionId: s.id });
      if (title === undefined) return;
      store.setTitle(s.id, title);
      this.pushSessionStatus(s);
      this.log.info(`session title: ${title}`, ctx);
    }).catch((e) => this.log.warn(`could not name the session: ${errMsg(e)}`, ctx));
  }

  /** Closes agents idle for longer than idle_dispose_minutes; their sessions reopen on the next run. */
  async sweepIdle(): Promise<void> {
    const minutes = this.o.sessions.idleDisposeMinutes;
    if (minutes <= 0) return;
    const closing: Promise<void>[] = [];
    for (const s of this.sessions.values()) {
      if (!s.persist && s.subagent) continue;
      if (!s.agent || s.pending > 0 || s.running || this.runningSubagents(s).length > 0) continue;
      if (this.now() - s.lastActive > minutes * 60_000) {
        this.log.info(`closed idle agent (idle over ${minutes} min)`, this.ctx(s));
        closing.push(this.disposeSubagents(s).then(() => this.closeAgent(s)));
      }
    }
    await Promise.all(closing);
  }

  /** Detaches the session's agent first, so a run meanwhile opens a fresh one, then closes it. */
  private async closeAgent(s: SessionState): Promise<void> {
    const agent = s.agent;
    s.agent = undefined;
    await agent?.dispose().catch((e) => this.log.warn(`closing the agent failed: ${errMsg(e)}`, this.ctx(s)));
  }

  private restartNotice(s: SessionState): string {
    return `rho is restarting; this run was interrupted (${this.o.store.get(s.id)?.title ?? UNTITLED}, ${s.short}).`;
  }

  /** Stops accepting new runs and waits for all in-flight runs to finish naturally before shutdown. */
  async drain(): Promise<void> {
    this.shuttingDown = true;
    const states = [...this.sessions.values()];
    await Promise.all(states.map((s) => s.chain.catch(() => {})));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const set of this.commandAborts.values()) for (const c of [...set]) c.abort();
    const states = [...this.sessions.values()];
    for (const s of states) if (s.running) s.stopRequested = true;
    // A subagent's run is a tool call of its parent's: the parent's notice covers it.
    await Promise.all(states.filter((s) => s.running && s.persist).map((s) =>
      s.sink.reply(this.restartNotice(s)).catch((e) => this.log.warn(`restart notice failed: ${errMsg(e)}`, this.ctx(s)))));
    await Promise.all(states.map((s) => s.agent?.abort().catch(() => {})));
    await Promise.all(states.map((s) => s.chain));
    await Promise.all(states.filter((s) => s.persist).map((s) => this.disposeSubagents(s)));
    await Promise.all(states.map((s) => this.closeAgent(s)));
  }

  // --- RouterApi ---

  /**
   * /new: the place's session is detached and keeps running (its reply and approval prompts come here, headed),
   * and the place starts fresh. It keeps its grants and model override.
   */
  async offload(place: Place, _out: Outgoing): Promise<string> {
    const s = await this.detachCurrent(place);
    if (!s) return "Started a fresh session.";
    return `Detached ${this.o.store.get(s.id)?.title ?? UNTITLED} (${s.short}). Your next message starts a fresh session.`;
  }

  /** Detaches the place's session, if any, reporting here; it keeps running. Returns it. */
  private async detachCurrent(place: Place): Promise<SessionState | undefined> {
    const { store } = this.o;
    const key = placeId(place);
    const rec = store.attached(key);
    if (!rec) return undefined;
    const s = this.stateOf(rec.id, rec.platform);
    const runOut = this.runOut(s);
    store.detach(rec.id, key, place.title);
    this.pointDetached(s);
    await this.finishDetached(s, runOut);
    return s;
  }

  /**
   * The Outgoing a running attached session's run has been writing its progress to. A command's own out is a
   * different one (on Discord every message and interaction has its own progress message), so a session leaving
   * its place mid-run must finish this one.
   */
  private runOut(s: SessionState): Outgoing | undefined {
    const m = s.sink.mode;
    return s.running && m?.kind === "attached" ? m.out : undefined;
  }

  /**
   * Ends the progress message of a run whose session has left its place. Called after the sink is repointed,
   * so the run cannot write to the message after its closing line.
   */
  private async finishDetached(s: SessionState, runOut: Outgoing | undefined): Promise<void> {
    if (!runOut) return;
    try {
      await runOut.progress(`↪ Detached (${s.short}).`);
      await runOut.finishProgress(true);
    } catch (e) {
      this.log.warn(`progress finish failed: ${errMsg(e)}`, this.ctx(s));
    }
  }

  /** A detached session that runs `text` and reports to this place. */
  async background(place: Place, text: string): Promise<string> {
    const { store } = this.o;
    const key = placeId(place);
    const id = newSessionId();
    store.create({ id, platform: place.platform, attachedPlace: null, attachedTitle: null, reportPlace: key, reportTitle: place.title, now: this.now() });
    this.refreshShorts();
    const s = this.stateOf(id, place.platform);
    this.pointDetached(s);
    this.enqueue(s, place, s.sink, text, undefined, "message");
    return `Started ${s.short} in the background; its reply will come here.`;
  }

  /** The state of a session named by id (any length of prefix), or the error text. */
  private byId(id: string, withSubagents = false): { id: string } | { error: string } {
    const live = withSubagents ? [...this.sessions.values()].flatMap((s) => [...s.subagents].map((x) => x.id)) : [];
    return resolveId(id, [...this.o.store.ids(), ...live]);
  }

  async approve(place: Place, scope: "once" | "session" | "always", id?: string): Promise<string | void> {
    return this.answerFor(place, scope, id);
  }

  async deny(place: Place, id?: string): Promise<string | void> {
    return this.answerFor(place, "deny", id);
  }

  private async answerFor(place: Place, choice: ApprovalChoice, id?: string): Promise<string | void> {
    let sid: string | undefined;
    if (id) {
      const r = this.byId(id, true);
      if ("error" in r) return r.error;
      sid = r.id;
    } else {
      // The attached session's prompt, or a running subagent's: its subagents' prompts count as its own.
      const rec = this.o.store.attached(placeId(place));
      // A command's install prompt in a place with no session is asked under the place's own key.
      const keys = [...(rec ? [rec.id, ...[...(this.sessions.get(rec.id)?.subagents ?? [])].map((x) => x.id)] : []), this.placeApprovalKey(place)];
      sid = keys.find((k) => this.o.approvals?.pending(k)) ?? rec?.id;
    }
    return this.answered(sid ? ((await this.o.approvals?.answer(sid, choice)) ?? "nothing") : "nothing");
  }

  private answered(r: AnswerResult): string | void {
    if (r === "nothing") return "Nothing is waiting for approval.";
    if (r === "not-offered") return "This call can only be allowed once or denied.";
  }

  async stop(place: Place, id?: string): Promise<string> {
    let s: SessionState | undefined;
    let stoppedCommand = false;
    if (id) {
      const r = this.byId(id, true);
      if ("error" in r) return r.error;
      s = this.sessions.get(r.id);
    } else {
      const ctrls = this.commandAborts.get(placeId(place));
      if (ctrls && ctrls.size > 0) {
        for (const c of [...ctrls]) c.abort();
        stoppedCommand = true;
      }
      s = this.attachedState(place);
    }
    const runningSubs = s ? this.runningSubagents(s) : [];
    const targetRunning = Boolean(s && (s.running || s.agent?.isStreaming));
    if (!targetRunning && runningSubs.length === 0) return stoppedCommand ? "Stopped." : "Nothing is running.";
    if (s && targetRunning) {
      if (s.subagent) s.subagent.bgStopped = true;
      s.stopRequested = true;
      s.abortRequested = true;
      await s.agent?.abort();
    }
    for (const sub of runningSubs) {
      if (sub.subagent) sub.subagent.bgStopped = true;
      sub.stopRequested = true;
      sub.abortRequested = true;
      await sub.agent?.abort();
    }
    return "Stopped.";
  }

  async steer(place: Place, out: Outgoing, text: string): Promise<void> {
    const s = this.sessionFor(place);
    if (!s.agent?.isStreaming) {
      this.enqueue(s, place, out, text, undefined, s.pending > 0 ? "queue" : "steer");
      return;
    }
    const stopping = !this.steerable(s, s.agent);
    if (!stopping && (await this.trySteer(s, s.agent, text))) {
      this.log.info("steered into the running run", placeId(place));
      this.o.approvals?.noteOwnerMessage(s.id, text);
      await out.ack("steered");
      return;
    }
    this.log.info(`queued as the next run (${stopping ? "the run is being stopped" : "pi refused the steer"})`, placeId(place));
    this.enqueue(s, place, out, text, undefined, "queue");
    await out.ack("queued");
  }

  async queue(place: Place, out: Outgoing, text: string): Promise<void> {
    const s = this.sessionFor(place);
    const busy = s.pending > 0;
    if (busy) this.log.info("queued as the next run (/queue)", placeId(place));
    this.enqueue(s, place, out, text, undefined, "queue");
    if (busy) await out.ack("queued");
  }

  /**
   * /refresh: reloads skills and reconnects MCP servers in the place's attached session. With a run
   * going it is queued after the run (never aborts the owner's work), and the reply says so.
   */
  async refresh(place: Place): Promise<string> {
    const s = this.attachedState(place);
    if (!s) return NOTHING_LOADED;
    const busy = s.running || s.pending > 0;
    if (busy) {
      s.pending++;
      // The reload happens before the next queued message starts: whichever step of the chain comes first does it.
      s.reloadWanted = true;
      s.chain = s.chain.then(() => this.reloadIfWanted(s)).finally(() => { s.pending--; this.pushSessionStatus(s); });
      return "Will refresh when this run ends.";
    }
    try {
      if (!s.agent) return NOTHING_LOADED;
      await s.agent.reload();
      if (s.agent.waitForMcp) {
        const report = formatMcpReport(await s.agent.waitForMcp(10_000));
        if (report) return `Reloaded skills and MCP servers.\n\n${report}`;
      }
      return "Reloaded skills and MCP servers.";
    } catch (e) {
      return `Could not refresh: ${errMsg(e)}`;
    }
  }

  /** Live MCP server statuses for the place's currently open session, if any. */
  mcpStatusFor(place: Place): McpStatusSnapshot | undefined {
    return this.attachedState(place)?.agent?.mcpStatus;
  }

  /** `/status`: summary of this place and rho as a whole (omitting approval mode per v3 design). */
  async statusReport(place: Place): Promise<string> {
    const key = placeId(place);
    const { store, runs, approvals } = this.o;
    const rec = store.attached(key);
    const s = rec ? this.sessions.get(rec.id) : undefined;
    const now = this.now();
    const short = rec ? (s?.short ?? shortIds(store.ids()).get(rec.id) ?? rec.id) : undefined;
    const sessionLine = rec ? `${rec.title ?? UNTITLED} (${short})` : "none";

    const maxTurns = runs.maxTurns === 0 ? "∞" : String(runs.maxTurns);
    let runLine = "idle";
    if (this.isRunning(s)) {
      const elapsed = s!.runStartedAt !== undefined ? formatElapsed(now - s!.runStartedAt) : "0s";
      const queued = s!.pending > 1 ? `, ${s!.pending - 1} queued` : "";
      runLine = `running (turn ${s!.turns}/${maxTurns}, ${elapsed}${queued})`;
    }

    const subs = [...(s ? this.runningSubagents(s) : []), ...this.commandSubagents(key)];
    const subLine = subs.length
      ? `${subs.length} running (${subs.map((sub) => `${sub.short}: turn ${sub.turns}, ${sub.runStartedAt !== undefined ? formatElapsed(now - sub.runStartedAt) : "0s"}`).join("; ")})`
      : "none";

    const steps = rec ? this.o.plans?.get(rec.id) : undefined;
    let planLine = "none";
    if (steps?.length) {
      const at = steps.findIndex((st) => st.status === "in_progress");
      if (at >= 0) planLine = `${at + 1}/${steps.length} ${steps[at]!.text}`;
      else planLine = `${steps.filter((st) => st.status === "done").length}/${steps.length} done`;
    }

    const model = this.modelOf(rec, s);
    const tokens = s?.agent?.contextTokens() ?? null;
    const window = s?.agent?.contextWindow() ?? this.o.contextWindow?.(model) ?? null;
    const contextText = tokens === null && window === null
      ? "unknown"
      : `${tokens === null ? "?" : compactCount(tokens)} / ${window === null ? "?" : compactCount(window)}`;

    const pendingParts: string[] = [];
    if (approvals) {
      if (rec && approvals.pending(rec.id)) pendingParts.push(approvals.pendingTool?.(rec.id) ?? "waiting");
      for (const sub of subs) {
        if (approvals.pending(sub.id)) pendingParts.push(`${approvals.pendingTool?.(sub.id) ?? "waiting"} (${sub.short})`);
      }
      const pk = this.placeApprovalKey(place);
      if (approvals.pending(pk)) pendingParts.push(approvals.pendingTool?.(pk) ?? "waiting");
    }
    const pendingLine = pendingParts.length ? pendingParts.join(", ") : "none";

    let detachedRunning = 0;
    for (const st of this.sessions.values()) {
      if (st.persist && this.isRunning(st) && store.get(st.id)?.attachedPlace === null) detachedRunning++;
    }

    const snap = this.mcpStatusFor(place);
    const mcpReport = snap ? formatMcpReport(snap) : undefined;
    let mcpLines: string[];
    if (mcpReport) {
      mcpLines = mcpReport.split("\n");
    } else if (snap) {
      mcpLines = ["MCP servers: none configured"];
    } else {
      const configured = this.o.configuredMcpNames?.() ?? [];
      mcpLines = configured.length
        ? ["MCP servers:", ...configured.map((n) => `  ${n}: not connected yet (no session open)`)]
        : ["MCP servers: no session open yet"];
    }

    return [
      "This place:",
      `  Session: ${sessionLine}`,
      `  Run: ${runLine}`,
      `  Subagents: ${subLine}`,
      `  Plan: ${planLine}`,
      `  Model: ${model} (context: ${contextText})`,
      `  Pending approval: ${pendingLine}`,
      "",
      "rho:",
      `  Detached running: ${detachedRunning}`,
      ...mcpLines.map((l) => `  ${l}`),
    ].join("\n");
  }

  private async reloadIfWanted(s: SessionState): Promise<void> {
    if (!s.reloadWanted) return;
    s.reloadWanted = false;
    try {
      await s.agent?.reload();
      if (s.persist && s.agent?.waitForMcp) {
        const report = formatMcpReport(await s.agent.waitForMcp(10_000));
        if (report) await s.sink.notice(`Reloaded skills and MCP servers.\n\n${report}`);
      }
    } catch (e) {
      this.log.warn(`refresh failed: ${errMsg(e)}`, this.ctx(s));
    }
  }

  async compact(place: Place): Promise<"compacted" | "nothing"> {
    const s = this.attachedState(place);
    if (!s) return "nothing";
    // Always on the session's queue: pi's compact() aborts a running prompt, and pi refuses a prompt during compaction.
    s.pending++;
    const done = s.chain.then(() => this.compactNow(s)).finally(() => { s.pending--; this.pushSessionStatus(s); });
    s.chain = done.then(() => {}, () => {});
    return done;
  }

  private async compactNow(s: SessionState): Promise<"compacted" | "nothing"> {
    if (!s.agent) return "nothing";
    try {
      await s.agent.compact();
      return "compacted";
    } catch (e) {
      if (/nothing to compact|already compacted/i.test(errMsg(e))) return "nothing";
      this.log.error(`compact failed: ${errMsg(e)}`, this.ctx(s));
      throw e;
    }
  }

  /** Shows, sets or resets the attached session's model; setting one gives the place a session if it has none. */
  async model(place: Place, arg: string): Promise<string> {
    const { store } = this.o;
    const primary = this.o.defaultRole.primary;
    try {
      if (!arg) {
        const rec = store.attached(placeId(place));
        if (rec?.modelOverride) return `Model: ${rec.modelOverride} (session override)`;
        return `Model: ${this.attachedState(place)?.agent?.modelRef ?? refString(primary)}`;
      }
      if (arg === "reset") {
        const rec = store.attached(placeId(place));
        if (rec) {
          await this.sessions.get(rec.id)?.agent?.setModel(primary);
          store.setModelOverride(rec.id, null);
        }
        return `Model reset to ${refString(primary)}`;
      }
      const ref = parseModelRef(arg);
      const problem = this.o.checkModel?.(arg);
      if (problem) return problem;
      const s = this.sessionFor(place);
      await s.agent?.setModel(ref);
      store.setModelOverride(s.id, arg);
      return `Model for this session: ${arg}`;
    } catch (e) {
      return errMsg(e);
    }
  }

  private isRunning(s: SessionState | undefined): boolean {
    return !!s && (s.running || s.pending > 0 || !!s.agent?.isStreaming);
  }

  private stateText(s: SessionState | undefined): string {
    return this.isRunning(s) ? `running ${s!.turns}/${this.o.runs.maxTurns}` : "idle";
  }

  private whereText(r: SessionRecord, key: string): string {
    if (r.attachedPlace) return `${r.attachedTitle ?? r.reportTitle}${r.attachedPlace === key ? " (here)" : ""}`;
    return `detached → ${r.reportTitle}`;
  }

  /**
   * Attaches a stored session to this place, with its pending prompt; the place's own session is detached and
   * the session's old place told.
   */
  async load(place: Place, out: Outgoing, id: string): Promise<string> {
    const { store, approvals } = this.o;
    const r = this.byId(id);
    if ("error" in r) return r.error;
    const key = placeId(place);
    const rec = store.get(r.id)!;
    if (rec.attachedPlace === key) return "Already here.";
    const s = this.stateOf(rec.id, rec.platform);
    const title = rec.title ?? UNTITLED;
    const here = this.o.outgoingFor(key) ?? out;
    // Its pending prompt comes here first, as on redirect, unless it is already shown here (a detached session
    // reporting here). It is posted through the Outgoing the sink is about to point at, which gives the handle
    // the attached sink would; so a post that fails changes nothing, and the prompt stays answerable where it is.
    const shownHere = rec.attachedPlace === null && rec.reportPlace === key;
    if (!shownHere) {
      const rollbackSink = s.sink;
      const moved: string[] = [];
      try {
        const line = `↪ Moved to ${place.title}.`;
        if (approvals?.pending(rec.id)) {
          await approvals.move(rec.id, s.sink.through({ kind: "attached", out: here }), line);
          moved.push(rec.id);
        }
        for (const sub of s.subagents) {
          if (!approvals?.pending(sub.id)) continue;
          await approvals.move(sub.id, sub.sink.through({ kind: "attached", out: here }), line);
          moved.push(sub.id);
        }
      } catch (e) {
        for (const mid of moved) {
          const target = mid === rec.id ? rollbackSink : [...s.subagents].find((x) => x.id === mid)?.sink;
          if (target) await approvals?.move(mid, target, "Move rolled back.").catch(() => {});
        }
        return `Could not move the prompt: ${errMsg(e)}`;
      }
    }
    const old = await this.detachCurrent(place);
    // A running session taken from another place: its progress message there is finished once it points here.
    const runOut = rec.attachedPlace ? this.runOut(s) : undefined;
    store.attach(rec.id, key, place.title);
    s.sink.point({ kind: "attached", out: here });
    if (rec.attachedPlace) {
      await this.finishDetached(s, runOut);
      const oldOut = this.o.outgoingFor(rec.attachedPlace);
      await oldOut?.reply(`↪ ${title} (${s.short}) moved to ${place.title}.`)
        .catch((e) => this.log.warn(`move notice failed: ${errMsg(e)}`, rec.attachedPlace!));
    }
    const hist = this.sessionHistory(rec.id) ?? [];
    if (s.agent && s.platform !== place.platform) {
      if (this.isRunning(s)) s.reopenAfterRun = true;
      else await this.closeAgent(s);
    }
    s.platform = place.platform;
    here.history?.(hist);
    if (rec.attachedPlace) this.pushStatus(rec.attachedPlace);
    this.pushStatus(key);
    let text = `Loaded ${title} (${s.short}) here.`;
    if (old && this.isRunning(old)) text += ` ${store.get(old.id)?.title ?? UNTITLED} (${old.short}) keeps running in the background.`;
    if (place.platform === "discord" && !here.history) {
      const recap = formatResumeRecap(hist);
      if (recap) text += `\n\n${recap}`;
    }
    return text;
  }

  /** Makes this place the report place of a running detached session. */
  async redirect(place: Place, id: string): Promise<string> {
    const { store } = this.o;
    const r = this.byId(id);
    if ("error" in r) return r.error;
    const rec = store.get(r.id)!;
    const s = this.sessions.get(rec.id);
    const short = shortIds(store.ids()).get(rec.id) ?? rec.id;
    if (!this.isRunning(s)) return `${short} is not running; use /session load ${short} to bring it here.`;
    if (rec.attachedPlace) return `${rec.title ?? UNTITLED} (${short}) is attached to ${rec.attachedTitle ?? rec.reportTitle}; use /session load ${short}.`;
    const key = placeId(place);
    if (!this.o.outgoingFor(key)) return "Cannot post here.";
    const prev = s!.sink.mode;
    store.setReport(rec.id, key, place.title);
    this.pointDetached(s!);
    try {
      await this.o.approvals?.move(rec.id, s!.sink, `↪ Moved to ${place.title}.`);
      // A running subagent's sink follows the parent's, now pointed here.
      for (const sub of s!.subagents) await this.o.approvals?.move(sub.id, sub.sink, `↪ Moved to ${place.title}.`);
    } catch (e) {
      store.setReport(rec.id, rec.reportPlace, rec.reportTitle);
      if (prev) s!.sink.point(prev);
      return `Could not move the prompt: ${errMsg(e)}`;
    }
    return `${rec.title ?? UNTITLED} (${short}) will report here.`;
  }

  /** Structured list of recent sessions for WebUI session switcher and sidebar. */
  sessionList(placeKey: string): {
    id: string;
    short: string;
    title: string;
    where: string;
    attachedHere: boolean;
    detached: boolean;
    running: boolean;
    turns: number;
    lastActive: number;
  }[] {
    const recs = this.o.store.recent(20);
    const shorts = shortIds(this.o.store.ids());
    return recs.map((r) => {
      const s = this.sessions.get(r.id);
      return {
        id: r.id,
        short: shorts.get(r.id) ?? r.id,
        title: r.title ?? UNTITLED,
        where: this.whereText(r, placeKey),
        attachedHere: r.attachedPlace === placeKey,
        detached: r.attachedPlace === null,
        running: this.isRunning(s),
        turns: s?.turns ?? 0,
        lastActive: r.lastActive,
      };
    });
  }

  async listSessions(place: Place): Promise<string> {
    const rows = this.sessionList(placeId(place));
    if (rows.length === 0) return "No sessions yet.";
    const now = this.now();
    return rows.map((r) => [
      r.short, r.title, r.where, this.stateText(this.sessions.get(r.id)), age(now - r.lastActive),
    ].join("  ")).join("\n");
  }

  async sessionInfo(place: Place, id: string): Promise<string> {
    const r = this.byId(id);
    if ("error" in r) return r.error;
    const rec = this.o.store.get(r.id)!;
    const s = this.sessions.get(rec.id);
    const tokens = s?.agent?.contextTokens() ?? null;
    const model = this.modelOf(rec, s);
    const ap = this.o.approvals;
    const pending = ap?.pending(rec.id) ? (ap.pendingTool?.(rec.id) ?? "yes") : "none";
    return [
      `Title: ${rec.title ?? UNTITLED}`,
      `Id: ${rec.id}`,
      `Where: ${this.whereText(rec, placeId(place))}`,
      `Model: ${model}`,
      `Context tokens: ${tokens ?? "unknown"}`,
      `State: ${this.stateText(s)}`,
      `Pending approval: ${pending}`,
      ...(this.o.plans?.get(rec.id)?.length ? ["", "Plan:", ...planLines(this.o.plans!.get(rec.id)!)] : []),
    ].join("\n");
  }

  /** A session's model: its override, else its open agent's, else the default role's primary. */
  private modelOf(rec: SessionRecord | undefined, s: SessionState | undefined): string {
    return rec?.modelOverride ?? s?.agent?.modelRef ?? refString(this.o.defaultRole.primary);
  }

  /** The plan's in-progress step for the progress line, when there is one. */
  private planInLine(s: SessionState): PlanInLine | undefined {
    const steps = this.o.plans?.get(s.id);
    if (!steps?.length) return undefined;
    const at = steps.findIndex((st) => st.status === "in_progress");
    return at >= 0 ? { at: at + 1, of: steps.length, step: steps[at]!.text } : undefined;
  }

  /** What a place's status line shows: its attached session, the model, and the context used of the window. */
  status(placeKey: string): StatusView {
    const rec = this.o.store.attached(placeKey);
    const s = rec && this.sessions.get(rec.id);
    const model = this.modelOf(rec, s || undefined);
    const window = s?.agent?.contextWindow() ?? this.o.contextWindow?.(model) ?? null;
    // Whole numbers: the TUI's v3 parser refuses a fractional count and would drop the connection.
    const whole = (n: number | null) => (n === null ? null : Math.round(n));
    const commandSubs = this.commandSubagents(placeKey).length;
    const sessionRunning = rec ? this.isRunning(s || undefined) : false;
    const runningSubs = rec && s ? this.runningSubagents(s).length : 0;
    // A command's subagent (an /install) or a running background subagent is activity at the place even when the parent is idle.
    const running = sessionRunning || runningSubs > 0 || commandSubs > 0;
    const subagents = runningSubs + commandSubs;
    return {
      ...(rec ? { session: { short: s?.short ?? shortIds(this.o.store.ids()).get(rec.id) ?? rec.id, title: rec.title ?? UNTITLED } } : {}),
      model,
      contextTokens: whole(s?.agent?.contextTokens() ?? null),
      contextWindow: whole(window),
      ...(rec && this.o.plans?.get(rec.id)?.length ? { plan: this.o.plans!.get(rec.id)! } : {}),
      ...(running ? { running: true } : {}),
      ...(subagents > 0 ? { subagents } : {}),
    };
  }

  /** Persisted transcript entries for the session attached to `placeKey`, if any. */
  history(placeKey: string): HistoryEntry[] | undefined {
    const rec = this.o.store.attached(placeKey);
    return rec ? (this.sessionHistory(rec.id) ?? []) : undefined;
  }

  private sessionHistory(sessionId: string): HistoryEntry[] | undefined {
    const file = this.sessions.get(sessionId)?.agent?.sessionFile ?? this.o.store.get(sessionId)?.file;
    if (!file) return undefined;
    return readSessionHistory(file, this.o.runs.progress === "detailed");
  }

  /** Best effort: a status that cannot be built or sent is logged, and never breaks a run or a command. */
  private pushStatus(placeKey: string): void {
    try {
      this.o.outgoingFor(placeKey)?.status?.(this.status(placeKey));
    } catch (e) {
      this.log.warn(`status update failed: ${errMsg(e)}`, placeKey);
    }
  }

  /** Pushes the status of the place the session is attached to, if any. */
  private pushSessionStatus(s: SessionState): void {
    const key = this.o.store.get(s.id)?.attachedPlace;
    if (key) this.pushStatus(key);
  }

  /** For autocomplete: "<short>  <title>" per recent session, newest first. */
  sessionChoices(prefix: string): { value: string; label: string }[] {
    const shorts = shortIds(this.o.store.ids());
    return this.o.store.recent(20)
      .filter((r) => r.id.startsWith(prefix))
      .map((r) => { const short = shorts.get(r.id) ?? r.id; return { value: short, label: `${short}  ${r.title ?? UNTITLED}` }; });
  }

  async deleteSession(place: Place, id: string, confirm: boolean): Promise<string> {
    const { store } = this.o;
    const r = this.byId(id);
    if ("error" in r) return r.error;
    const rec = store.get(r.id)!;
    const s = this.sessions.get(rec.id);
    const short = s?.short ?? shortIds(store.ids()).get(rec.id) ?? rec.id;
    const title = rec.title ?? UNTITLED;
    if (!confirm) return `Delete ${title} (${short})? This cannot be undone. Send /session delete ${short} confirm to delete it.`;
    if (this.isRunning(s) || (s && this.runningSubagents(s).length > 0)) return `${title} (${short}) is running; /stop ${short} first.`;
    if (s) {
      await this.disposeSubagents(s);
      await this.closeAgent(s);
      this.sessions.delete(rec.id);
    }
    if (rec.file) {
      rmSync(rec.file, { force: true });
      this.o.approvals?.clearSession(rec.file);
    }
    store.delete(rec.id);
    this.o.plans?.delete(rec.id);
    this.refreshShorts();
    // The place it was attached to now has none; the place the command came from is told by message().
    if (rec.attachedPlace && rec.attachedPlace !== placeId(place)) this.pushStatus(rec.attachedPlace);
    return `Deleted ${title} (${short}).`;
  }
}

/** The plan as /session info shows it: one line per step, in checkbox form. */
function planLines(steps: PlanStep[]): string[] {
  return steps.map((st) => `- [${st.status === "in_progress" ? "~" : st.status === "done" ? "x" : " "}] ${st.text}`);
}

/** "now" under a minute, then minutes, hours, days. */
function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const mrem = min % 60;
  return mrem > 0 ? `${hr}h ${mrem}m` : `${hr}h`;
}

const RESUME_RECAP_EXCHANGES = 5;
const RESUME_CLIP_CHARS = 180;

/** Formats up to the last 5 owner/rho exchanges from session history, each line clipped for Discord `/resume`. */
export function formatResumeRecap(hist: readonly HistoryEntry[]): string {
  const exchanges: { you?: string; rhos: string[] }[] = [];
  for (const e of hist) {
    if (e.kind === "you") {
      exchanges.push({ you: e.text, rhos: [] });
    } else if (e.kind === "rho") {
      if (exchanges.length === 0) exchanges.push({ rhos: [] });
      exchanges[exchanges.length - 1]!.rhos.push(e.text);
    }
  }
  const recent = exchanges.slice(-RESUME_RECAP_EXCHANGES);
  if (recent.length === 0) return "";
  const clip = (s: string) => {
    const clean = s.replace(/\s+/g, " ").trim();
    return clean.length > RESUME_CLIP_CHARS ? `${clean.slice(0, RESUME_CLIP_CHARS - 1)}…` : clean;
  };
  const lines: string[] = [];
  for (const ex of recent) {
    if (ex.you !== undefined) lines.push(`> **You:** ${clip(ex.you)}`);
    for (const r of ex.rhos) lines.push(`**rho:** ${clip(r)}`);
  }
  return lines.join("\n");
}
