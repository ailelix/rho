import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import type { ApprovalControl } from "../approval/service.ts";
import type { UndoStore } from "../undo/store.ts";
import type { RhoConfig } from "../config/load.ts";
import type { Agent, OpenAgentUsageContext, RunMessages } from "../engine/agent.ts";
import type { BtwSnapshot } from "../engine/context.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import type { CatalogProvider } from "../models/catalog.ts";
import { parseModelRef, type ModelRef } from "../models/ref.ts";
import type { ResolvedRole } from "../models/roles.ts";
import type { GoalJudge } from "../reflect/goal.ts";
import type { Reflector } from "../reflect/reflect.ts";
import type { Verdict } from "../reflect/verdict.ts";
import type { RunItem, RunView } from "../reflect/view.ts";
import type { GoalStore, PlanStore, SessionStore } from "../store/db.ts";
import type { RunStore } from "../store/runs.ts";
import type { MediaStore } from "../store/media.ts";
import type { CommandRegistry } from "./commands.ts";
import { newSessionId, resolveId, shortIds } from "./ids.ts";
import { placeId, type Outgoing, type Place, type StatusView } from "./platform.ts";
import { SessionSink, type SinkMode } from "./sink.ts";
import type { Titler } from "./title.ts";
import type { PeerRequest } from "../utils/peer.ts";
import type { PausableTimer } from "../utils/pausable-timer.ts";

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
  /** true for a cron task that writes a temporary JSONL file so it can resume across a restart. */
  persistFile?: boolean;
  /** true for the built-in silent memory upkeep run. */
  upkeep?: boolean;
  /** Live usage attribution for calls made by this agent. */
  usageContext?(): OpenAgentUsageContext;
}

export interface BtwOpenRequest {
  sessionId: string;
  platform: string;
  place(): Place;
  model: ModelRef;
  sink: Outgoing;
  approvalKey: string;
  snapshot: BtwSnapshot;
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
  /** Undo records for file writes, for `/undo`; absent when rho runs without a data dir. */
  undo?: UndoStore;
  /** Activity's run records; absent in tests that do not exercise Activity. */
  runStore?: RunStore;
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
  /** Pinned `/goal` store, default budgets, and judge. */
  goals?: GoalStore;
  goal?: RhoConfig["goal"];
  goalJudge?: GoalJudge;
  /** Image cache for history entries; absent when the platform cannot show images. */
  media?: MediaStore;
  /** rho's `<agentDir>/skills`: history shows a real `/skill` invocation as `🧩 name` instead of the skill's body. */
  skillsDir?: string;
  /** Names of MCP servers configured in `<agentDir>/mcp.json`, for `/status` before a session opens. */
  configuredMcpNames?: () => string[];
  /**
   * Opens a subagent's agent: the parent's tools minus the subagent tool (no nesting) and the platform's
   * message tools. Absent when no session can spawn one (tests that do not exercise it).
   */
  openSubagent?(r: OpenRequest, parent: SessionState, o?: SubagentOptions): Promise<Agent>;
  /** Opens a throwaway in-memory session for `/btw` from a parent session's snapshot. */
  openBtw?(r: BtwOpenRequest): Promise<Agent>;
  /**
   * Opens an ACP agent configured as `[acp.agents.<name>]` for one subagent. It spawns its child lazily on the
   * first prompt and keeps one ACP session for the subagent's life; progress is one line per ACP tool/plan update.
   */
  openAcp?(name: string, o: { approvalKey: string; progress(line: string): void; cwd?: string }): Promise<Agent>;
  /** Names of the configured ACP agents, for the subagent tool's role list and for validating `acp:<name>`. */
  acpAgents?(): string[];
  /** Platform names whose places carry external peers, not the owner (currently "a2a"). */
  peerPlatforms?: Set<string>;
  /** Days after which an idle peer session is offloaded; 0 keeps it. */
  peerIdleOffloadDays?: number;
  now?(): number;
  /** Reviews a run's reply before it is posted; absent when the reflect role is unset. */
  reflect?: {
    reflector: Reflector;
    maxChars: number;
    withheld: readonly string[];
    /**
     * One more prompt in the same session, given the concern, returning the revised text. Because it prompts
     * the agent via the run's `prompt` wrapper, revision turns count against `maxTurns` and observe `/stop`.
     */
    revise(
      agent: Agent,
      view: RunView,
      verdict: Verdict,
      turn: number,
      prompt?: (text: string) => Promise<RunMessages>,
    ): Promise<string | undefined>;
  };
  /** Schedules fn after ms; returns a cancel function. Injectable so tests need not wait minutes. */
  after?(fn: () => void, ms: number): () => void;
  /**
   * Takes a place's pending watch context, oldest first, deleting it. The Router prepends it to the next
   * owner message as quoted data; returns [] when there is none. Peer places never call it.
   */
  watchPending?(place: string): string[];
  /** Builds a recall block of matching memory notes for an owner message, skipping notes already seen in context. */
  recall?(text: string, seen: (slug: string, rev: string) => boolean): string | undefined;
  log?: Logger;
}

/** One session's run state. Where it is (attached, or where it reports) lives in the store, not here. */
export interface SessionState {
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
  /** Reload before the next queued message; owner edits are quiet, while /refresh and /learn report MCP state. */
  reloadWanted: false | "refresh" | "edit";
  agent: Agent | undefined;
  chain: Promise<void>;
  pending: number;
  /** Number of owner `"queue"` messages currently waiting in `chain` ahead of execution. */
  queuedOwnerPrompts: number;
  running: boolean;
  /** /stop (or /new, or shutdown) asked to stop the current run. */
  stopRequested: boolean;
  /** Set by `Router.shutdown()` on active runs so `rho.db` keeps them marked running for resume on next start. */
  interruptedByShutdown?: boolean;
  /** rho asked pi to abort the current run (a stop or a limit); pi keeps streaming until it settles. */
  abortRequested: boolean;
  /** Cancels an in-flight reflect review when `/stop` or a time limit lands between turn end and reply. */
  reflectAbort?: AbortController;
  /** Pausable `runs.max_minutes` limit timer for the active run; paused while an approval prompt waits. */
  clock?: PausableTimer;
  /** Turns taken by the current (or last) run, for /session list and info. */
  turns: number;
  /** Timestamp when the active run started (`undefined` when idle), for `/status`. */
  runStartedAt: number | undefined;
  /** The current (or last) run's id, shared by its approval records and undo records. */
  runId: string | undefined;
  lastActive: number;
  /** The subagents this session's run has going: their prompts follow it, and /approval answers them. */
  subagents: Set<SessionState>;
  /** Recorded from the current run, so a subagent it starts is attended exactly when it is, with its grants and owner words. */
  attended: boolean;
  cron?: { entry: string };
  title?: string;
  preGrants: string[] | undefined;
  /** The owner messages of the session's active (or most recent) run, inherited by subagents. */
  runOwnerMessages: string[];
  /** Where a session that is not stored (a cron task) belongs, for the tools its subagents are given. */
  place: Place | undefined;
  /** The configured ACP agent a subagent drives, when its role was `acp:<name>`. */
  acp?: string;
  /** A per-subagent working directory for an ACP session. */
  acpCwd?: string;
  /** The peer request behind the current run, inherited by subagents and never added to owner messages. */
  peerRequest?: PeerRequest;
  /** Non-undefined for a subagent session: its parent, resolved role, short task label, and run mode flags. */
  subagent?: {
    parent: SessionState;
    role: ResolvedRole;
    task: string;
    background: boolean;
    bgStopped: boolean;
  };
  /** The session whose run opened this subagent, set for every subagent (kept or not); only the run clock's pause walk reads it. */
  openedBy?: SessionState;
  /** Usage attribution metadata for non-persisted / subagent / fallback runs. */
  upkeep?: boolean;
  cronEntryId?: string;
  isSubagent?: boolean;
  isInstall?: boolean;
  parentSessionId?: string;
  roleName?: string;
  usedFallback?: boolean;
}

/** What started a run, for the log: a message on an idle session, /steer on an idle session, input that waited its turn, a cron task, a webhook trigger, a parent's tool call, a `/goal` round, or a post-restart resume. */
export type Trigger = "message" | "steer" | "queue" | "cron" | "webhook" | "subagent" | "resume" | "goal";

export { RESUME_PROMPT } from "./internal-prompts.ts";

/** Thrown by `Router.unattended` when `Router.shutdown()` interrupts an active cron task so the scheduler keeps its trigger `running` for resume. */
export class RunInterruptedError extends Error {
  constructor() {
    super("run interrupted by shutdown");
    this.name = "RunInterruptedError";
  }
}

export interface RunInput {
  text: string;
  images?: ImageContent[];
  /** The model the agent opens on (unless the session has an override), and the fallback chain. */
  role: ResolvedRole;
  /** false only for a cron task: plan 3's unattended approval rules apply. */
  attended: boolean;
  cron?: { entry: string };
  preGrants?: string[];
  trigger: Trigger;
  /** What the approval run is told the owner said; the prompt text when absent. */
  ownerText?: string;
  /** An attended run's owner messages so far, overriding `[ownerText]`: a resumed run's recorded words, or inherited by a subagent. */
  ownerMessages?: string[];
  /** Text written by the parent agent (subagent task/message), never the owner's words. */
  delegatedText?: string;
  /** Non-owner context for the run (e.g. a background subagent wake report). */
  nonOwnerContext?: string;
  /** An external A2A peer's request that started this run; never the owner's words. */
  peerRequest?: PeerRequest;
  /** Emits a succeeded-tool line when `[runs] progress = "detailed"`. */
  onDetail?(line: string): void;
  /** Subagent short id prefix passed through to `detailLine`. */
  subagentShort?: string;
  /** Skip Reflect for internal runs whose output is not posted to the owner (upkeep, subagents). */
  skipReflect?: boolean;
}

export interface RunResult {
  rendered: string;
  ok: boolean;
  outcome: string;
  /** The reply's text when the run succeeded. */
  replyText?: string;
  /** The text the agent was prompted with, after any image description. */
  prompted: string;
  /** Raw run details captured for `/goal` judging. */
  judgeInfo?: { ownerText: string; reply: string; tools: RunItem[]; turns: number };
}

export const TYPING_MS = 8000;
export const UNTITLED = "(untitled)";
export const refString = (r: ModelRef) => `${r.provider}/${r.model}${r.level ? `:${r.level}` : ""}`;
export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function isRunning(s: SessionState | undefined): boolean {
  return !!s && (s.running || s.pending > 0 || !!s.agent?.isStreaming);
}

/** The key a command's prompts in a place are asked under: the place's own, whatever session is attached; no run owns it and no move takes it. */
export function placeApprovalKey(place: Place): string {
  return `place:${placeId(place)}`;
}

/** The key a `/btw` side question in a place asks approvals under, isolated from active runs and `/install`. */
export function btwApprovalKey(place: Place): string {
  return `btw:${placeId(place)}`;
}

/**
 * Shared internal state and minimal helpers used across Router, RouterSubagents, RouterSessionOps and RouterViews.
 */
export class RouterCore {
  readonly sessions = new Map<string, SessionState>();
  /** The throwaway parents of in-flight command subagents (an /install): what /status and the status line count at their place. */
  readonly commandRuns = new Set<SessionState>();
  readonly now: () => number;
  readonly after: (fn: () => void, ms: number) => () => void;
  readonly log: Logger;
  shuttingDown = false;
  private statusProvider?: (placeKey: string) => StatusView;
  /** Agents being opened by session id, so concurrent commands and a run share one open. */
  private readonly opening = new Map<string, Promise<Agent>>();

  constructor(readonly o: RouterOptions) {
    this.now = o.now ?? Date.now;
    this.after = o.after ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
    this.log = o.log ?? defaultLog;
  }

  setStatusProvider(fn: (placeKey: string) => StatusView): void {
    this.statusProvider = fn;
  }

  newState(id: string, short: string, platform: string, persist: boolean, follow?: () => SinkMode | undefined): SessionState {
    const state: SessionState = {
      id, short, sink: new SessionSink(() => ({ short: state.short, title: state.title ?? this.o.store.get(id)?.title ?? UNTITLED }), follow), platform, persist, reopenAfterRun: false, reloadWanted: false,
      agent: undefined, chain: Promise.resolve(), pending: 0, queuedOwnerPrompts: 0, running: false, stopRequested: false, abortRequested: false, turns: 0, runStartedAt: undefined, runId: undefined,
      lastActive: this.now(), subagents: new Set(), attended: true, preGrants: undefined, runOwnerMessages: [], place: undefined,
    };
    return state;
  }

  stateOf(id: string, platform: string): SessionState {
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
  sessionFor(place: Place): SessionState {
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
  refreshShorts(): void {
    const liveSubs = [...this.sessions.values()].filter((s) => !s.persist && s.subagent).map((s) => s.id);
    const shorts = shortIds([...this.o.store.ids(), ...liveSubs]);
    for (const s of this.sessions.values()) if (s.persist || s.subagent) s.short = shorts.get(s.id) ?? s.short;
  }

  /** The state of the session attached to a place, when it has one in memory. */
  attachedState(place: Place): SessionState | undefined {
    const rec = this.o.store.attached(placeId(place));
    return rec && this.sessions.get(rec.id);
  }

  /** A stored session's place: the one it is attached to, else the one it reports to. */
  placeOf(id: string): Place {
    const r = this.o.store.get(id);
    if (!r) throw new Error(`session ${id} is not stored`);
    const [key, title] = r.attachedPlace ? [r.attachedPlace, r.attachedTitle ?? r.reportTitle] : [r.reportPlace, r.reportTitle];
    const i = key.indexOf(":");
    return { platform: key.slice(0, i), key: key.slice(i + 1), title };
  }

  /** What a session's log lines carry: its place, or for a session never stored (a cron task) its short id. */
  isPeerPlatform(name: string): boolean {
    return this.o.peerPlatforms?.has(name) ?? false;
  }

  /** Whether a place id ("a2a:<contextId>") belongs to a peer-carrying platform. */
  isPeerPlace(placeKey: string): boolean {
    const at = placeKey.indexOf(":");
    return at > 0 && this.isPeerPlatform(placeKey.slice(0, at));
  }

  ctx(s: SessionState): string {
    const r = this.o.store.get(s.id);
    return r ? (r.attachedPlace ?? r.reportPlace) : s.short;
  }

  ownerSessionId(s: SessionState): string | undefined {
    return s.persist ? s.id : s.parentSessionId;
  }

  usageContextFor(s: SessionState): OpenAgentUsageContext {
    const sid = this.ownerSessionId(s);
    if (s.isInstall) {
      return {
        source: "install",
        ...(sid ? { sessionId: sid } : {}),
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        ...(s.runId ? { runId: s.runId } : {}),
        role: s.roleName ?? "default",
      };
    }
    if (s.isSubagent) {
      return {
        source: "subagent",
        ...(sid ? { sessionId: sid } : {}),
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        ...(s.runId ? { runId: s.runId } : {}),
        ...(s.roleName ? { role: s.roleName } : {}),
      };
    }
    if (s.upkeep) {
      return {
        source: "upkeep",
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        ...(s.runId ? { runId: s.runId } : {}),
        role: s.roleName ?? "memory",
      };
    }
    if (!s.persist) {
      return {
        source: "cron",
        ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
        ...(s.runId ? { runId: s.runId } : {}),
        role: s.roleName ?? "cron",
      };
    }
    const rec = this.o.store.get(s.id);
    const role = rec?.modelOverride && !s.usedFallback ? undefined : "default";
    return {
      source: rec?.attachedPlace ? "attached" : "detached",
      sessionId: s.id,
      ...(s.runId ? { runId: s.runId } : {}),
      ...(role ? { role } : {}),
    };
  }

  request(s: SessionState, place: () => Place, file: string | undefined, model: ModelRef, upkeep?: boolean, persistFile?: boolean): OpenRequest {
    return {
      sessionId: s.id,
      platform: s.platform,
      place,
      file,
      model,
      sink: s.sink,
      approvalKey: s.id,
      persist: s.persist,
      ...(persistFile ? { persistFile: true } : {}),
      usageContext: () => this.usageContextFor(s),
      ...(upkeep ? { upkeep: true } : {}),
    };
  }

  /**
   * The session's agent, opened when it is not loaded (after an idle close or a restart). Concurrent callers
   * share one open, so `/context` or `/btw` racing a run never replaces the run's agent with a second one.
   * Returns whether this call opened it, for the one-time MCP status notice.
   */
  async ensureAgent(s: SessionState, role: ResolvedRole): Promise<{ agent: Agent; opened: boolean }> {
    if (s.agent) return { agent: s.agent, opened: false };
    const inFlight = this.opening.get(s.id);
    if (inFlight) return { agent: await inFlight, opened: false };
    const p = (async () => {
      const rec = this.o.store.get(s.id);
      const file = rec?.file && existsSync(rec.file) ? rec.file : undefined;
      const model = rec?.modelOverride ? parseModelRef(rec.modelOverride) : role.primary;
      const agent = await this.o.open(this.request(s, () => this.placeOf(s.id), file, model));
      if (s.agent) {
        // A run that bypassed this helper opened one meanwhile; keep it and drop the extra.
        await agent.dispose().catch((e) => this.log.warn(`closing the spare agent failed: ${errMsg(e)}`, this.ctx(s)));
        return s.agent;
      }
      s.agent = agent;
      if (s.persist && agent.sessionFile) this.o.store.setFile(s.id, agent.sessionFile);
      return agent;
    })();
    this.opening.set(s.id, p);
    try {
      return { agent: await p, opened: true };
    } finally {
      if (this.opening.get(s.id) === p) this.opening.delete(s.id);
    }
  }

  /** The state of a session named by id (any length of prefix), or the error text. */
  byId(id: string, withSubagents = false): { id: string } | { error: string } {
    const live = withSubagents
      ? [...this.sessions.values()].flatMap((s) => [
          ...(s.cron ? [s.id] : []),
          ...[...s.subagents].map((x) => x.id),
        ])
      : [];
    return resolveId(id, [...new Set([...this.o.store.ids(), ...live])]);
  }

  /** Detaches the session's agent first, so a run meanwhile opens a fresh one, then closes it. */
  async closeAgent(s: SessionState): Promise<void> {
    const agent = s.agent;
    s.agent = undefined;
    await agent?.dispose().catch((e) => this.log.warn(`closing the agent failed: ${errMsg(e)}`, this.ctx(s)));
  }

  /** Best effort: a status that cannot be built or sent is logged, and never breaks a run or a command. */
  pushStatus(placeKey: string): void {
    try {
      if (this.statusProvider) this.o.outgoingFor(placeKey)?.status?.(this.statusProvider(placeKey));
    } catch (e) {
      this.log.warn(`status update failed: ${errMsg(e)}`, placeKey);
    }
  }

  /** Pushes the status of the place the session is attached to, if any. */
  pushSessionStatus(s: SessionState): void {
    const key = this.o.store.get(s.id)?.attachedPlace;
    if (key) this.pushStatus(key);
  }
}
