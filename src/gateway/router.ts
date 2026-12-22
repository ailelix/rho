import type { ImageContent } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import type { AnswerResult } from "../approval/service.ts";
import type { ApprovalChoice } from "../approval/view.ts";
import type { Agent, RunMessage, RunMessages } from "../engine/agent.ts";
import type { LiveSubagentInfo } from "../engine/extensions.ts";
import { repairDanglingToolCalls } from "../engine/session-repair.ts";
import { formatMcpReport, type McpStatusSnapshot } from "../mcp/transport.ts";
import type { CatalogProvider } from "../models/catalog.ts";
import { parseModelRef } from "../models/ref.ts";
import type { ResolvedRole } from "../models/roles.ts";
import { formatGoalVerdict } from "../reflect/goal.ts";
import { shouldReflect } from "../reflect/reflect.ts";
import { asideLine } from "../reflect/verdict.ts";
import { buildView, type RunItem } from "../reflect/view.ts";
import { type RouterApi, withIcon } from "./commands.ts";
import { peerCommandAllowed, peerCommandVisible } from "./peer-commands.ts";
import { PEER_COMMAND_DENIED } from "./peer-commands.ts";
import type { HistoryEntry } from "./history.ts";
import { hasSessionMessages, readSessionHistory } from "./history.ts";
import { goalContinuePrompt, goalStartPrompt, learnPrompt } from "./internal-prompts.ts";
import { newSessionId, shortIds } from "./ids.ts";
import { type GoalRecord } from "../store/db.ts";
import { noteMarkers, recalledSlugs } from "../memory/notes.ts";
import { textOf } from "../memory/recall.ts";
import type { RunKind, RunStatus } from "../store/runs.ts";
import { placeId, type CommandInfo, type Gateway, type Outgoing, type Place, type StatusView } from "./platform.ts";
import { detailLine, progressLine, recallDetailLine } from "./progress.ts";
import { renderReply, replyFromMessages, type Reply } from "./reply.ts";
import {
  btwApprovalKey,
  errMsg,
  isRunning,
  placeApprovalKey,
  refString,
  RESUME_PROMPT,
  RouterCore,
  RunInterruptedError,
  TYPING_MS,
  UNTITLED,
  type OpenRequest,
  type RouterOptions,
  type RunInput,
  type RunResult,
  type SessionState,
  type SubagentOptions,
  type Trigger,
} from "./router-core.ts";
import { RouterSessionOps } from "./session-ops.ts";
import { RouterSubagents } from "./subagents.ts";
import { formatElapsed, RouterViews } from "./views.ts";
import { undoCommand } from "../undo/command.ts";
import { pausableTimer } from "../utils/pausable-timer.ts";
import { promptOnlyOut } from "./cron-prompts.ts";

export type { BtwOpenRequest, OpenRequest, RouterOptions, SubagentOptions } from "./router-core.ts";

/** What the approval run is told when the owner replies to a cron output; the output itself is never shown to it. */
const CRON_REPLY_NOTE = "(The user is replying to an earlier cron trigger's output, not shown here.)";
/** The same rule for watch items the Router prepended as context: summaries and items are not owner words. */
const WATCH_CONTEXT_NOTE = "(Watch notices were included as context; their text is not the user's words.)";

/** /refresh with nothing loaded: the next message opens the agent, which loads skills and MCP servers then. */
/** Posted as soon as an idle /refresh starts; the result follows once skills and MCP servers are back. */
const REFRESHING = "Refreshing skills and MCP servers…";
const NOTHING_LOADED = "No session is open here yet; your next message loads the current skills and MCP servers.";
const NOTHING_TO_LEARN = "Nothing to learn from yet: this place has no conversation.";

export class Router implements Gateway, RouterApi {
  private readonly core: RouterCore;
  private readonly subs: RouterSubagents;
  private readonly views: RouterViews;
  private readonly sessionOps: RouterSessionOps;
  private readonly commandAborts = new Map<string, Set<AbortController>>();
  private readonly activeBtw = new Map<string, Promise<string>>();

  // Aliased onto the shared core so internal test hooks keep working unchanged.
  private readonly o: RouterOptions;
  private readonly sessions: Map<string, SessionState>;
  private readonly commandRuns: Set<SessionState>;

  constructor(o: RouterOptions) {
    this.core = new RouterCore(o);
    this.o = this.core.o;
    this.sessions = this.core.sessions;
    this.commandRuns = this.core.commandRuns;

    this.subs = new RouterSubagents(this.core, {
      runLoop: (s, input) => this.runLoop(s, input),
      steerable: (s, agent) => this.steerable(s, agent),
      trySteer: (s, agent, text, images) => this.trySteer(s, agent, text, images),
      enqueue: (s, place, out, text, images, trigger, ownerText) => this.enqueue(s, place, out, text, images, trigger, ownerText),
    });
    this.views = new RouterViews(this.core, {
      runningSubagents: (s) => this.subs.runningSubagents(s),
      commandSubagents: (placeKey) => this.subs.commandSubagents(placeKey),
    });
    this.core.setStatusProvider((placeKey) => this.views.status(placeKey));
    this.sessionOps = new RouterSessionOps(this.core, this.views, {
      enqueue: (s, place, out, text, images, trigger, ownerText) => this.enqueue(s, place, out, text, images, trigger, ownerText),
      runningSubagents: (s) => this.subs.runningSubagents(s),
      disposeSubagents: (parent) => this.subs.disposeSubagents(parent),
    });
  }

  /** The state of a session the Router knows, for serve's tool wiring. */
  sessionState(id: string): SessionState {
    const s = this.core.sessions.get(id);
    if (!s) throw new Error(`no session ${id}`);
    return s;
  }

  /** The key a command's prompts in a place are asked under: the place's own, whatever session is attached; no run owns it and no move takes it. */
  placeApprovalKey(place: Place): string {
    return placeApprovalKey(place);
  }

  // --- Subagent delegation ---

  runSubagentAt(place: Place, out: Outgoing, task: string, role: string, o?: SubagentOptions): Promise<string> {
    return this.subs.runSubagentAt(place, out, task, role, o);
  }

  subagentInfos(sessionId: string): LiveSubagentInfo[] {
    return this.subs.subagentInfos(sessionId);
  }

  runSubagent(parent: SessionState, task: string, role: string, o?: SubagentOptions): Promise<string> {
    return this.subs.runSubagent(parent, task, role, o);
  }

  spawnSubagent(parent: SessionState, task: string, role: string, background = false, cwd?: string): Promise<string> {
    return this.subs.spawnSubagent(parent, task, role, background, cwd);
  }

  sendToSubagent(parent: SessionState, id: string, message: string, background = false): Promise<string> {
    return this.subs.sendToSubagent(parent, id, message, background);
  }

  // --- Gateway & command discovery ---

  isPeerPlace(place: Place): boolean {
    return this.core.isPeerPlace(placeId(place));
  }

  commandList(place?: Place): CommandInfo[] {
    const peer = place !== undefined && this.core.isPeerPlace(placeId(place));
    return this.core.o.commands.list()
      .filter((c) => !peer || peerCommandVisible(c.name))
      .map(({ name, description, usage }) => ({ name, description, usage }));
  }

  complete(text: string, place?: Place): { value: string; label: string }[] {
    // A command's complete() reads a trailing space as "the next word starts here"; running a command trims it.
    const m = this.core.o.commands.match(text, { keepTrailing: true });
    if (!m) return [];
    if (place !== undefined && this.core.isPeerPlace(placeId(place)) && !peerCommandAllowed(m.command.name, m.args)) return [];
    return m.command.complete?.(m.args, this) ?? [];
  }

  async models(o?: { force?: boolean }): Promise<CatalogProvider[]> {
    return (await this.core.o.models?.(o)) ?? [];
  }

  async answerApproval(id: string, choice: ApprovalChoice): Promise<boolean> {
    return (await this.core.o.approvals?.answerById(id, choice)) ?? false;
  }

  /**
   * A run nobody is watching: a cron task. It gets its own session, in memory only, opened for this trigger and
   * disposed afterwards, so it never shares the place's agent, chain, approval run or session file with the owner's
   * conversation. Its sink has no mode, so nothing but the returned reply leaves it; `attended: false` applies
   * plan 3's unattended approval rules, plus the entry's pre-grants.
   */
  async unattended(
    place: Place,
    text: string,
    preGrants: string[],
    role: ResolvedRole,
    o?: {
      upkeep?: boolean;
      cronEntryId?: string;
      roleName?: string;
      sessionFile?: string;
      persistFile?: boolean;
      onSessionFile?: (file: string) => void;
      /** The cron entry's prompt the approval run is shown; `text` when absent (a resumed trigger passes its entry's body). */
      ownerText?: string;
      /** Display name for the cron entry, used to label approval prompts in the place and Activity. */
      entryName?: string;
      /** Activity trigger for fresh unattended runs; defaults to `"cron"`. */
      trigger?: "cron" | "webhook";
    },
  ): Promise<string> {
    const id = newSessionId();
    const s = this.core.newState(id, shortIds([...this.core.o.store.ids(), id]).get(id)!, place.platform, false);
    s.place = place;
    s.upkeep = Boolean(o?.upkeep);
    s.cronEntryId = o?.cronEntryId;
    s.roleName = o?.roleName ?? (o?.upkeep ? "memory" : "cron");
    s.interruptedByShutdown = false;
    // The entry's body is the run's owner message, so a subagent it opens inherits the owner's words.
    s.runOwnerMessages = [o?.ownerText ?? text];
    const cron = o?.entryName && !o.upkeep ? { entry: o.entryName } : undefined;
    if (cron) {
      s.title = cron.entry;
      const key = placeId(place);
      s.sink.point({
        kind: "detached",
        out: promptOnlyOut(this.core.o.outgoingFor(key), (m) => this.core.log.warn(m, key)),
      });
    }
    this.core.sessions.set(id, s);
    s.running = true;
    try {
      const existingFile = o?.sessionFile && existsSync(o.sessionFile) ? o.sessionFile : undefined;
      s.agent = await this.core.o.open(
        this.core.request(s, () => place, existingFile, role.primary, o?.upkeep, Boolean(o?.persistFile)),
      );
      if (s.agent.sessionFile) o?.onSessionFile?.(s.agent.sessionFile);
      const run = this.runLoop(s, {
        text,
        role,
        attended: false,
        ...(cron ? { cron } : {}),
        preGrants,
        trigger: existingFile ? "resume" : (o?.trigger ?? "cron"),
        ...(o?.ownerText !== undefined ? { ownerText: o.ownerText } : {}),
        ...(o?.upkeep ? { skipReflect: true } : {}),
      });
      s.chain = run.then(() => {}, () => {});
      const result = await run;
      if (s.interruptedByShutdown) throw new RunInterruptedError();
      return result.rendered;
    } finally {
      s.running = false;
      await this.subs.disposeSubagents(s);
      this.core.sessions.delete(id);
      await this.core.closeAgent(s);
    }
  }

  // --- Message intake, steering, queueing, and run loop ---

  async message(place: Place, out: Outgoing, text: string, images?: ImageContent[], quoted?: string): Promise<void> {
    const key = placeId(place);
    const peer = this.core.isPeerPlace(key);
    const m = this.core.o.commands.match(text);
    if (m) {
      if (peer && !peerCommandAllowed(m.command.name, m.args)) {
        await out.reply(PEER_COMMAND_DENIED);
        return;
      }
      this.core.log.info(`command /${m.command.name}`, key);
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
      this.core.pushStatus(key);
      return;
    }
    await this.deliver(place, out, text, images, quoted);
  }

  /** Deliver an expanded prompt while approval, recall and history hear the owner's own task. */
  async messageAs(place: Place, out: Outgoing, text: string, ownerText: string): Promise<void> {
    await this.deliver(place, out, text, undefined, undefined, ownerText);
  }

  private async deliver(place: Place, out: Outgoing, text: string, images: ImageContent[] | undefined, quoted: string | undefined, ownerOverride?: string): Promise<void> {
    const key = placeId(place);
    const peer = this.core.isPeerPlace(key);
    const s = this.core.sessionFor(place);
    s.lastActive = this.core.now();
    // A reply to a cron output carries that output into this run as quoted context. The approval run is told only
    // the owner's own words, plus a fixed line: cron output is a page or a script's stdout, never the owner's voice.
    const rawOwnerText = ownerOverride ?? text;
    let ownerText = peer ? "" : rawOwnerText;
    if (quoted && !peer) {
      ownerText = `${rawOwnerText}\n\n${CRON_REPLY_NOTE}`;
      text = `[Earlier output from a cron trigger]\n${quoted}\n\n${text}`;
    }
    // Watch items wait here rather than in a session file: the next owner message carries them as quoted data,
    // and the approval run hears only the owner's words plus one fixed note.
    // A /skill run (an ownerOverride) leaves them for the next plain message: a skill prompt carries no quoted text.
    const pending = !peer && ownerOverride === undefined ? this.core.o.watchPending?.(key) ?? [] : [];
    if (pending.length > 0) {
      text = `[Watch notices since your last message]\n${pending.join("\n\n")}\n\n${text}`;
      ownerText = ownerText ? `${ownerText}\n\n${WATCH_CONTEXT_NOTE}` : WATCH_CONTEXT_NOTE;
    }
    if (!peer && this.core.o.recall) {
      const seenSet = new Set<string>();
      const messages = s.agent?.contextSnapshot().messages;
      if (messages) {
        for (const msg of messages) {
          if (!msg || typeof msg !== "object") continue;
          const rec = msg as { role?: unknown; content?: unknown };
          if (rec.role !== "user") continue;
          for (const marker of noteMarkers(textOf(rec.content))) {
            seenSet.add(`${marker.slug}\0${marker.rev}`);
          }
        }
      }
      const block = this.core.o.recall(rawOwnerText, (slug, rev) => seenSet.has(`${slug}\0${rev}`));
      if (block) {
        text = `${block}\n\n${text}`;
      }
    }
    if (!s.agent?.isStreaming) {
      // While a run is between its last turn and its reply (reflect holds that window open), the message waits:
      // say so, rather than leaving the owner with silence for the length of a review.
      const waiting = s.pending > 0 || s.running;
      this.enqueue(s, place, out, text, images, waiting ? "queue" : "message", ownerText, ownerOverride);
      if (waiting) await out.ack("queued");
      return;
    }
    let why = "busy_input = queue";
    if (this.core.o.runs.busyInput === "steer") {
      why = "the run is being stopped";
      if (this.steerable(s, s.agent)) {
        const agent = s.agent;
        const p = await this.prepare(s, agent, text, images);
        // The run may have ended or been stopped while the vision model was describing; steering then would lose the message.
        if (this.steerable(s, agent) && (await this.trySteer(s, agent, p.text, p.images))) {
          this.core.log.info("steered into the running run", placeId(place));
          this.showRecall(s.sink, text);
          if (!peer) this.noteOwnerMessage(s, ownerText);
          await out.ack("steered");
          return;
        }
        why = this.steerable(s, agent) ? "pi refused the steer" : s.abortRequested ? "the run is being stopped" : "the run ended meanwhile";
        ({ text, images } = p);
      }
    }
    this.core.log.info(`queued as the next run (${why})`, placeId(place));
    this.enqueue(s, place, out, text, images, "queue", ownerText, ownerOverride);
    await out.ack("queued");
  }

  /** An owner message steered into the running run: the approval run hears it, and a resume after a restart will too. */
  private noteOwnerMessage(s: SessionState, text: string): void {
    if (this.core.isPeerPlatform(s.platform)) return;
    s.runOwnerMessages.push(text);
    this.core.o.approvals?.noteOwnerMessage(s.id, text);
    if (s.persist) this.core.o.store.appendRunOwnerText(s.id, text);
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
      this.core.log.warn(`steer refused, queueing instead: ${errMsg(e)}`, this.core.ctx(s));
      return false;
    }
  }

  /** For an agent that cannot see images: describe them, append the description to the text, drop the images. */
  private async prepare(s: SessionState, agent: Agent, text: string, images?: ImageContent[]): Promise<{ text: string; images?: ImageContent[] }> {
    const { describeImages, agentSeesImages } = this.core.o;
    if (!images?.length || !describeImages || !agentSeesImages || agentSeesImages(agent)) return { text, images };
    const sid = this.core.ownerSessionId(s);
    let note: string;
    try {
      note = await describeImages(images, sid ? { sessionId: sid } : undefined);
    } catch (e) {
      this.core.log.warn(`image description failed: ${errMsg(e)}`, this.core.ctx(s));
      note = `[Images could not be described: ${errMsg(e)}]`;
    }
    return { text: text ? `${text}\n\n${note}` : note };
  }

  /** In detailed progress, names the memory notes recall attached to a message, like a tool line. */
  private showRecall(sink: Outgoing, text: string): void {
    if (this.core.o.runs.progress !== "detailed") return;
    const slugs = recalledSlugs(text);
    if (!slugs.length) return;
    void sink.detail?.(recallDetailLine(slugs)).catch((e) => this.core.log.warn(`detail progress failed: ${errMsg(e)}`));
  }

  private enqueue(s: SessionState, place: Place, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string, titleText?: string): void {
    const countsAsOwnerQueue = trigger === "queue";
    if (countsAsOwnerQueue) s.queuedOwnerPrompts++;
    s.pending++;
    s.chain = s.chain
      .then(async () => {
        if (countsAsOwnerQueue) s.queuedOwnerPrompts = Math.max(0, s.queuedOwnerPrompts - 1);
        await this.reloadIfWanted(s);
        await this.run(s, placeId(place), out, text, images, trigger, ownerText, titleText);
      })
      .catch((e) => this.core.log.error(`run crashed: ${errMsg(e)}`, this.core.ctx(s)))
      .finally(() => {
        s.pending--;
        this.core.pushSessionStatus(s);
      });
  }

  async whenIdle(place: Place): Promise<void> {
    const s = this.core.attachedState(place);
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
  /** `titleText` names a new session instead of the prompt (a /skill run: its task, not the skill's body). */
  private async run(s: SessionState, placeKey: string, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string, titleText?: string): Promise<void> {
    if (this.core.shuttingDown) return;
    const { sink } = s;
    // Only while the session is still attached to the place whose message started this run does the sink point
    // at that place's out. A session offloaded since stays pointed at its report place, and one loaded into
    // another place since runs attached there.
    const attachedPlace = this.core.o.store.get(s.id)?.attachedPlace;
    if (attachedPlace === placeKey) sink.point({ kind: "attached", out });
    else if (attachedPlace) this.sessionOps.pointAttached(s, attachedPlace);
    else this.sessionOps.pointDetached(s);
    s.running = true;
    s.interruptedByShutdown = false;
    // A resumed run is prompted with RESUME_PROMPT, which is rho's sentence, not the owner's: its approvals are
    // told the owner's words recorded when the interrupted run started (and any steered in since).
    // A background-subagent wake run (`trigger === "subagent"`) has no owner messages of its own; its report
    // goes to approvals as non-owner context and is never stored in run_owner_texts.
    const isWake = trigger === "subagent";
    const isPeer = this.core.isPeerPlace(placeKey);
    const peerFrom = `a2a:${placeKey.slice(placeKey.indexOf(":") + 1)}`;
    const rec = this.core.o.store.get(s.id);
    // A resume reads the peer from the persisted run; a background-subagent wake keeps the peer its subagent
    // inherited; a peer place carries the current peer message. A goal round of a peer session reuses the
    // request that started it, not rho's continuation prompt.
    const peerRequest = trigger === "resume"
      ? (rec?.runPeer ?? undefined)
      : trigger === "subagent"
        ? s.peerRequest
        : isPeer
          ? (trigger === "goal" ? (s.peerRequest ?? { from: peerFrom, text }) : { from: peerFrom, text })
          : undefined;
    const ownerMessages =
      trigger === "resume"
        ? (peerRequest ? [] : (rec?.runOwnerTexts ?? []))
        : isWake || peerRequest
          ? []
          : undefined;
    const nonOwnerContext = isWake ? (ownerText ?? text) : undefined;
    s.runOwnerMessages = ownerMessages ? [...ownerMessages] : [ownerText ?? text];
    s.peerRequest = peerRequest;
    if (s.persist) {
      this.core.o.store.setRunning(s.id, true);
      if (trigger !== "resume") this.core.o.store.setRunOwnerTexts(s.id, ownerMessages ?? [ownerText ?? text]);
      this.core.o.store.setRunPeer(s.id, peerRequest ?? null);
      const goal = this.core.o.goals?.get(s.id);
      if (trigger === "goal" && goal && goal.status === "active" && goal.round === 0) {
        this.core.o.goals!.set({ ...goal, round: 1, startedAt: this.core.now() });
      }
    }
    this.core.pushSessionStatus(s);
    const ctx = this.core.ctx(s);
    const sendFailed = (what: string) => (e: unknown) => this.core.log.warn(`${what} failed: ${errMsg(e)}`, ctx);
    const typing = () => {
      // Typing is best effort and repeats every few seconds, so its failures are only debug lines.
      try { sink.typing().catch((e) => this.core.log.debug(`typing failed: ${errMsg(e)}`, ctx)); } catch { /* best effort */ }
    };
    typing();
    const typingTimer = setInterval(typing, TYPING_MS);
    this.showRecall(sink, text);
    try {
      const r = await this.runLoop(s, {
        text, role: this.core.o.defaultRole, attended: true, trigger,
        onDetail: (line) => { void sink.detail?.(line).catch(sendFailed("detail progress")); },
        ...(images ? { images } : {}),
        ...(isWake || peerRequest ? { ownerText: "" } : ownerText === undefined ? {} : { ownerText }),
        ...(ownerMessages ? { ownerMessages } : {}),
        ...(nonOwnerContext !== undefined ? { nonOwnerContext } : {}),
        ...(peerRequest ? { peerRequest } : {}),
      });
      // A run stopped by /stop (or /new) ends silently: the command itself replies.
      const stoppedByRequest = r.outcome === "aborted" && s.stopRequested;
      // A run cut off by shutdown says nothing here: it resumes on the next start. One that finishes during a
      // drain is not resumed, so it still posts.
      const handledGoal = !s.interruptedByShutdown && !stoppedByRequest
        ? await this.handleGoalAfterRun(s, sink, placeKey, out, r)
        : false;
      if (!s.interruptedByShutdown && !stoppedByRequest && !handledGoal) await sink.reply(r.rendered);
      await sink.finishProgress(r.ok).catch(sendFailed("progress finish"));
      const agent = s.agent;
      if (agent?.sessionFile) this.core.o.store.setFile(s.id, agent.sessionFile);
      const nameFrom = ownerMessages ? ownerMessages[0] : (titleText ?? r.prompted);
      if (r.replyText !== undefined && nameFrom !== undefined) this.nameSession(s, nameFrom, r.replyText);
      const tokens = agent?.contextTokens() ?? null;
      const { compactAt } = this.core.o.sessions;
      const window = agent?.contextWindow() ?? null;
      if (agent && compactAt > 0 && tokens !== null && window && tokens > compactAt * window) {
        await agent.compact().catch((e) => this.core.log.warn(`compact failed: ${errMsg(e)}`, ctx));
      }
    } catch (e) {
      this.core.log.error(`run failed: ${errMsg(e)}`, ctx);
      try {
        await sink.reply(renderReply({ kind: "error", message: errMsg(e) }));
        await sink.finishProgress(false);
      } catch (e2) {
        this.core.log.error(`could not report run failure: ${errMsg(e2)}`, ctx);
      }
    } finally {
      clearInterval(typingTimer);
      s.running = false;
      // A peer place keeps the last request for wake and goal rounds; every other run clears it.
      if (!isPeer) s.peerRequest = undefined;
      s.lastActive = this.core.now();
      if (s.persist && !s.interruptedByShutdown) {
        this.core.o.store.setRunning(s.id, false);
        this.core.o.store.setResumeCount(s.id, 0);
        this.core.o.store.setRunOwnerTexts(s.id, null);
        this.core.o.store.setRunPeer(s.id, null);
      }
    }
    if (s.reopenAfterRun) {
      s.reopenAfterRun = false;
      await this.core.closeAgent(s);
    }
  }

  /**
   * The one run loop every session's run goes through: the approval run, the turn and minute limits, the
   * fallback over the role's chain, and reflect. It renders the result; the caller decides where it goes.
   */
  private async runLoop(s: SessionState, o: RunInput): Promise<RunResult> {
    const ctx = this.core.ctx(s);
    const started = this.core.now();
    s.runStartedAt = started;
    this.core.log.info(`run start (trigger: ${o.trigger})`, ctx);
    s.stopRequested = false;
    s.abortRequested = false;
    s.turns = 0;
    s.attended = o.attended;
    s.cron = o.cron;
    s.preGrants = o.preGrants;
    const { sink } = s;
    const ownerSid = this.core.ownerSessionId(s);
    // Keep the run's inherited owner words on the state, so a subagent it opens still carries them.
    if (o.ownerMessages !== undefined) s.runOwnerMessages = [...o.ownerMessages];
    else if (!o.attended) s.runOwnerMessages = [o.ownerText ?? o.text];
    // Every run gets its own id before anything can be approved, recorded or skipped under it.
    const runId = crypto.randomUUID();
    s.runId = runId;
    // Activity's row exists from the first moment: a crash leaves `running`, which startup turns into `interrupted`.
    const activityKind: RunKind = s.isSubagent || o.trigger === "subagent"
      ? "subagent"
      : s.upkeep
        ? "upkeep"
        : o.trigger === "resume"
          ? "resume"
          : o.trigger === "goal"
            ? "goal"
            : o.peerRequest
              ? "peer"
              : !s.persist || o.trigger === "cron" || o.trigger === "webhook"
                ? "cron"
                : "chat";
    const activityPlace = s.isSubagent || o.trigger === "subagent"
      ? undefined
      : s.persist
        ? this.core.ctx(s)
        : s.place
          ? placeId(s.place)
          : undefined;
    this.core.o.runStore?.start({
      id: runId,
      kind: activityKind,
      trigger: o.trigger,
      startedAt: started,
      ...(ownerSid ? { sessionId: ownerSid } : {}),
      ...(activityPlace ? { place: activityPlace } : {}),
      ...(s.cronEntryId ? { cronEntryId: s.cronEntryId } : {}),
    });
    let activityStatus: RunStatus = "failed";
    let activityHead: string | undefined;
    // The reviewer also sees the conversation before this run. Read once here, not per call; a peer run is no
    // conversation of the owner's, so it gets none.
    const historyFile = s.agent?.sessionFile ?? (s.persist ? this.core.o.store.get(s.id)?.file ?? undefined : undefined);
    let recentOwnerMessages: string[] | undefined;
    if (historyFile !== undefined && o.peerRequest === undefined) {
      // The reviewer hears a past /skill as `🧩 name task`, the owner's words, not the skill's body.
      const words = (await readSessionHistory(historyFile, false, undefined, this.core.o.skillsDir)).flatMap((e) => (e.kind === "you" ? [e.text] : []));
      if (words.length > 0) recentOwnerMessages = words.slice(-5);
    }
    const walkClock = (method: "pause" | "resume") => {
      for (let cur: SessionState | undefined = s; cur; cur = cur.openedBy) {
        cur.clock?.[method]();
      }
    };
    this.core.o.approvals?.beginRun(s.id, {
      out: sink, runId, ownerText: o.ownerText ?? o.text, attended: o.attended,
      clock: { pause: () => walkClock("pause"), resume: () => walkClock("resume") },
      ...(o.cron ? { cron: o.cron } : {}),
      ...(o.preGrants?.length ? { preGrants: o.preGrants } : {}),
      ...(ownerSid ? { sessionId: ownerSid } : {}),
      ...(o.ownerMessages ? { ownerMessages: o.ownerMessages } : {}),
      ...(recentOwnerMessages ? { recentOwnerMessages } : {}),
      ...(o.delegatedText !== undefined ? { delegatedMessages: [o.delegatedText] } : {}),
      ...(o.nonOwnerContext !== undefined ? { nonOwnerContext: [o.nonOwnerContext] } : {}),
      ...(o.peerRequest ? { peerRequest: o.peerRequest } : {}),
    });
    const { runs, store } = this.core.o;
    const sendFailed = (what: string) => (e: unknown) => this.core.log.warn(`${what} failed: ${errMsg(e)}`, ctx);
    s.clock = undefined;
    const cancelLimit = () => s.clock?.cancel();
    let turns = 0;
    let outcome = "failed";
    try {
      const { agent, opened } = await this.core.ensureAgent(s, o.role);
      if (opened && s.persist && agent.waitForMcp) {
        const report = formatMcpReport(await agent.waitForMcp(10_000));
        if (report) await sink.notice(report).catch(sendFailed("mcp status report"));
      }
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
      const promptOnce = async (t: string, imgs?: ImageContent[]): Promise<RunMessages> => {
        const r = await agent.prompt(t, imgs, {
          ...events,
          onTurnEnd: (n) => {
            turns = turnBase + n;
            s.turns = turns;
            this.core.pushSessionStatus(s);
            if (runs.maxTurns > 0 && turns >= runs.maxTurns && !limitNote) {
              limitNote = `⏹️ Stopped: reached ${runs.maxTurns} turns.`;
              s.abortRequested = true;
              void agent.abort();
            }
            if (runs.progressEvery > 0 && turns % runs.progressEvery === 0) {
              sink.progress(progressLine(turns, runs.maxTurns, lastTool, lastArgs, this.views.planInLine(s))).catch(sendFailed("progress update"));
            }
          },
        });
        said.push(...r.assistantMessages);
        turnBase = turns;
        return r;
      };
      if (runs.maxMinutes > 0) {
        s.clock = pausableTimer(
          { after: (f, ms) => this.core.after(f, ms), now: () => this.core.now() },
          runs.maxMinutes * 60_000,
          () => {
            limitNote ??= `⏹️ Stopped: reached ${runs.maxMinutes} minutes.`;
            s.abortRequested = true;
            s.reflectAbort?.abort();
            void agent.abort();
          },
        );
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
            this.core.log.warn(`fallback ${refString(next)} skipped: ${errMsg(e)}`, ctx);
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
          .catch((e) => this.core.log.warn(`could not restore model: ${errMsg(e)}`, ctx));
      }

      // Reflect: a second model reads the run and may force one revision, before anything is posted.
      // When a `/goal` is active on this session, the goal judge replaces reflect's per-run review.
      const goalRec = s.persist ? this.core.o.goals?.get(s.id) : undefined;
      const goalActive = Boolean(goalRec && goalRec.status === "active" && goalRec.round > 0);
      let aside: string | undefined;
      if (reply.kind === "text" && this.core.o.reflect && !o.skipReflect && !goalActive && !limitNote && !s.stopRequested) {
        const decided = await this.review(
          s, ctx, agent, o.ownerText ?? text, reply.text, transcript, turns, this.core.o.reflect, promptOnce, ownerSid, runId,
        );
        if (s.stopRequested) {
          reply = { kind: "aborted" };
        } else if (decided) {
          aside = decided.aside;
          // An empty revision is no revision: a model that answers with nothing must not blank the reply.
          if (decided.revised) reply = { kind: "text", text: decided.revised };
        }
      }

      let rendered: string;
      let judgeReply = reply.kind === "text" ? reply.text : "";
      if (limitNote) {
        // pi ends an aborted run with an empty aborted message; show the last message that has text.
        const msgs = said.map((m) => ({ ...m, stopReason: undefined }));
        let partial: Reply = { kind: "empty" };
        for (let i = msgs.length - 1; i >= 0; i--) {
          const r = replyFromMessages([msgs[i]!]);
          if (r.kind === "text") { partial = r; break; }
        }
        judgeReply = partial.kind === "text" ? partial.text : "";
        rendered = renderReply(partial, limitNote);
      } else {
        rendered = renderReply(reply);
        if (aside) rendered = `${rendered}\n\n${aside}`;
      }
      const ok = reply.kind === "text" && !limitNote;
      outcome = limitNote ? "limit" : reply.kind;
      activityStatus = outcome === "text" ? "done" : outcome === "aborted" || outcome === "limit" ? "stopped" : "failed";
      activityHead = rendered.slice(0, 200);
      // rho, not the agent, ends the reply with what the owner's absence skipped.
      const skipped = this.core.o.approvals?.skippedOf?.(s.id) ?? [];
      if (skipped.length > 0) {
        const lines = skipped.map((call) => `- ${call.tool}: ${call.detail.slice(0, 120)}`);
        rendered += `\n\n⏸ Skipped, waiting for you:\n${lines.join("\n")}`;
      }
      return {
        rendered,
        ok,
        outcome,
        prompted: text,
        ...(ok && reply.kind === "text" ? { replyText: reply.text } : {}),
        judgeInfo: { ownerText: o.ownerText ?? o.text, reply: judgeReply, tools: transcript, turns },
      };
    } finally {
      s.usedFallback = false;
      s.runStartedAt = undefined;
      // Read the skipped list before endRun clears the run's state.
      const skippedNow = this.core.o.approvals?.skippedOf?.(s.id) ?? [];
      this.core.o.runStore?.finish(runId, {
        status: activityStatus,
        endedAt: this.core.now(),
        turns,
        ...(activityHead !== undefined ? { replyHead: activityHead } : {}),
        ...(skippedNow.length > 0 ? { skipped: skippedNow } : {}),
      });
      this.core.o.approvals?.endRun(s.id);
      cancelLimit();
      s.clock = undefined;
      this.core.log.info(`run end: ${turns} turns, ${outcome}, ${this.core.now() - started} ms`, ctx);
    }
  }

  /**
   * Reviews one run's reply. Returns the aside to post and, when the reviewer forced it, the revised text.
   * A reviewer that throws or a revision that fails leaves the reply as the agent wrote it.
   */
  private async review(
    s: SessionState,
    ctx: string, agent: Agent, ownerText: string, reply: string, transcript: RunItem[], turns: number,
    cfg: NonNullable<RouterOptions["reflect"]>,
    promptOnce: (text: string) => Promise<RunMessages>,
    sessionId?: string,
    runId?: string,
  ): Promise<{ aside?: string; revised?: string } | undefined> {
    if (!shouldReflect({ reply, toolCalls: transcript.length, failed: false, stopped: s.stopRequested })) return undefined;
    const abortCtrl = new AbortController();
    s.reflectAbort = abortCtrl;
    try {
      const view = buildView({
        ownerText, reply, items: transcript, turns, maxChars: cfg.maxChars, withheld: cfg.withheld,
      });
      const verdict = await cfg.reflector.review(view, abortCtrl.signal, {
        ...(sessionId ? { sessionId } : {}),
        ...(runId ? { runId } : {}),
      });
      if (s.stopRequested || abortCtrl.signal.aborted) return undefined;
      // A debug line per review, so an operator can see reflect is running at all (the info lines are for
      // the kinds that change the reply).
      this.core.log.debug(`reflect ${verdict.kind}${"note" in verdict ? `: ${verdict.note}` : ""}`, ctx);
      const aside = asideLine(verdict);
      if (verdict.kind !== "concern" && verdict.kind !== "blocker") return { ...(aside ? { aside } : {}) };
      this.core.log.info(`reflect ${verdict.kind}: ${verdict.note}`, ctx);
      const revised = await cfg.revise(agent, view, verdict, turns, (promptText) => promptOnce(promptText));
      if (s.stopRequested || abortCtrl.signal.aborted) return undefined;
      return { ...(aside ? { aside } : {}), ...(revised ? { revised } : {}) };
    } catch (e) {
      if (s.stopRequested || abortCtrl.signal.aborted) return undefined;
      this.core.log.warn(`reflect failed, posting the reply as written: ${errMsg(e)}`, ctx);
      return undefined;
    } finally {
      if (s.reflectAbort === abortCtrl) s.reflectAbort = undefined;
    }
  }

  private async handleGoalAfterRun(s: SessionState, sink: Outgoing, placeKey: string, out: Outgoing, r: RunResult): Promise<boolean> {
    const goals = this.core.o.goals;
    if (!s.persist || !goals) return false;
    const goal = goals.get(s.id);
    if (!goal || goal.status !== "active" || goal.round <= 0) return false;
    const ctx = this.core.ctx(s);
    if (r.outcome === "aborted") {
      goals.set({ ...goal, status: "paused" });
      this.core.pushSessionStatus(s);
      return true;
    }
    if (r.outcome === "error") {
      goals.set({ ...goal, status: "paused" });
      this.core.pushSessionStatus(s);
      await sink.reply(`${r.rendered}\n\n🎯 Goal paused after error.`);
      return true;
    }
    const judge = this.core.o.goalJudge;
    if (!judge) {
      goals.set({ ...goal, status: "paused" });
      this.core.pushSessionStatus(s);
      await sink.reply(`${r.rendered}\n\n🎯 Goal paused: no goal judge configured.`);
      return true;
    }
    const now = this.core.now();
    const view = buildView({
      ownerText: r.judgeInfo?.ownerText ?? goal.text,
      reply: r.judgeInfo?.reply ?? (r.replyText ?? ""),
      items: r.judgeInfo?.tools ?? [],
      turns: r.judgeInfo?.turns ?? s.turns,
      maxChars: this.core.o.reflect?.maxChars ?? 12_000,
      withheld: this.core.o.reflect?.withheld ?? [],
    });
    const rec = this.core.o.store.get(s.id);
    const modelStr = rec?.modelOverride ?? s.agent?.modelRef;
    const fallbackRef = modelStr ? parseModelRef(modelStr) : this.core.o.defaultRole.primary;
    const abortCtrl = new AbortController();
    s.reflectAbort = abortCtrl;
    const verdict = await judge.judge(
      {
        goal: {
          text: goal.text,
          round: goal.round,
          maxRounds: goal.maxRounds,
          elapsedMs: Math.max(0, now - goal.startedAt),
          maxHours: goal.maxHours,
        },
        view,
        fallbackRef,
        sessionId: s.id,
        ...(s.runId ? { runId: s.runId } : {}),
      },
      abortCtrl.signal,
    ).finally(() => {
      if (s.reflectAbort === abortCtrl) s.reflectAbort = undefined;
    });

    if (s.interruptedByShutdown || s.stopRequested) return true;
    // Re-read in case `/goal clear` or `/stop` arrived while the judge was thinking.
    const current = goals.get(s.id);
    if (!current || current.status !== "active") {
      await sink.reply(r.rendered);
      return true;
    }
    const recorded = formatGoalVerdict(verdict);
    this.core.log.info(`goal round ${current.round}: ${recorded}`, ctx);

    switch (verdict.kind) {
      case "done": {
        goals.delete(s.id);
        this.core.pushSessionStatus(s);
        await sink.reply(`${r.rendered}\n\n🎯 goal reached`);
        return true;
      }
      case "blocked": {
        goals.set({ ...current, status: "blocked", lastVerdict: recorded });
        this.core.pushSessionStatus(s);
        await sink.reply(`${r.rendered}\n\n🎯 Goal paused (blocked): ${verdict.need}`);
        return true;
      }
      case "continue": {
        const afterNow = this.core.now();
        const elapsedMs = Math.max(0, afterNow - current.startedAt);
        const roundOut = current.maxRounds > 0 && current.round >= current.maxRounds;
        const hoursOut = current.maxHours > 0 && elapsedMs >= current.maxHours * 3_600_000;
        const maxR = current.maxRounds > 0 ? String(current.maxRounds) : "∞";
        if (roundOut || hoursOut) {
          const why = roundOut ? `round budget reached (${current.round}/${maxR})` : `time budget reached (${formatElapsed(elapsedMs)})`;
          goals.set({ ...current, status: "budget", lastVerdict: recorded });
          this.core.pushSessionStatus(s);
          await sink.reply(`${r.rendered}\n\n🎯 Goal paused (${why}). Remaining: ${verdict.left}`);
          return true;
        }
        const nextRound = current.round + 1;
        goals.set({ ...current, round: nextRound, lastVerdict: recorded });
        this.core.pushSessionStatus(s);
        await sink.reply(`🎯 round ${current.round}/${maxR}: ${verdict.left}`);
        if (s.queuedOwnerPrompts === 0) {
          const nextPlace = this.core.placeOf(s.id);
          const nextKey = placeId(nextPlace);
          const nextOut = nextKey === placeKey ? out : (this.core.o.outgoingFor(nextKey) ?? out);
          this.enqueue(s, nextPlace, nextOut, goalContinuePrompt(nextRound, verdict.left, current.text), undefined, "goal", current.text);
        }
        return true;
      }
    }
  }

  // --- Naming, sweep, drain, shutdown ---

  /**
   * Asks the title role for the session's name, once per session. It runs on the session's chain, so it
   * never delays the reply and never overlaps the next run, and any failure only logs.
   */
  private nameSession(s: SessionState, ownerText: string, reply: string): void {
    const { titler, store } = this.core.o;
    if (!titler || store.get(s.id)?.title != null) return;
    const ctx = this.core.ctx(s);
    s.chain = s.chain.then(async () => {
      const title = await titler.title({ ownerText, reply }, undefined, { sessionId: s.id });
      if (title === undefined) return;
      store.setTitle(s.id, title);
      this.core.pushSessionStatus(s);
      this.core.log.info(`session title: ${title}`, ctx);
    }).catch((e) => this.core.log.warn(`could not name the session: ${errMsg(e)}`, ctx));
  }

  /** Closes agents idle for longer than idle_dispose_minutes, and offloads expired peer sessions. */
  async sweepIdle(): Promise<void> {
    const minutes = this.core.o.sessions.idleDisposeMinutes;
    const peerDays = this.core.o.peerIdleOffloadDays ?? 30;
    const closing: Promise<void>[] = [];
    for (const s of this.core.sessions.values()) {
      if (!s.persist && s.subagent) continue;
      if (s.pending > 0 || s.running || this.subs.runningSubagents(s).length > 0) continue;
      if (minutes > 0 && s.agent && this.core.now() - s.lastActive > minutes * 60_000) {
        this.core.log.info(`closed idle agent (idle over ${minutes} min)`, this.core.ctx(s));
        closing.push(this.subs.disposeSubagents(s).then(() => this.core.closeAgent(s)));
      }
      if (peerDays > 0 && s.persist && this.core.isPeerPlatform(s.platform)
        && this.core.now() - s.lastActive > peerDays * 86_400_000) {
        const rec = this.core.o.store.get(s.id);
        if (!rec?.attachedPlace) continue;
        const place = this.core.placeOf(s.id);
        this.core.log.info(`offloaded peer session idle over ${peerDays} days`, this.core.ctx(s));
        await this.sessionOps.offload(place, s.sink);
      }
    }
    await Promise.all(closing);

    // After a restart peer sessions are loaded lazily, so expiry must come from the store too.
    const peerPlatforms = this.core.o.peerPlatforms;
    if (peerDays > 0 && peerPlatforms && peerPlatforms.size > 0) {
      const cutoff = this.core.now() - peerDays * 86_400_000;
      for (const rec of this.core.o.store.attachedIdle(peerPlatforms, cutoff)) {
        if (this.core.sessions.has(rec.id)) continue;
        const place = this.core.placeOf(rec.id);
        this.core.log.info(`offloaded peer session idle over ${peerDays} days`, rec.attachedPlace ?? undefined);
        await this.sessionOps.detachCurrent(place);
      }
    }
  }

  /** Stops accepting new runs and waits for all in-flight runs to finish naturally, posting their replies, before shutdown. */
  async drain(): Promise<void> {
    this.core.shuttingDown = true;
    const states = [...this.core.sessions.values()];
    await Promise.all(states.map((s) => s.chain.catch(() => {})));
  }

  private async prepareResumeRun(
    rec: { id: string; title: string | null; platform: string; file: string | null; attachedPlace: string | null; reportPlace: string; reportTitle: string },
    short: string,
    prompt: string,
    trigger: Trigger,
    ownerText?: string,
  ): Promise<void> {
    const { store } = this.core.o;
    const title = rec.title ?? UNTITLED;
    const targetKey = rec.attachedPlace ?? rec.reportPlace;
    const targetOut = this.core.o.outgoingFor(targetKey);
    if (rec.file) {
      const repaired = repairDanglingToolCalls(rec.file);
      if (repaired > 0) this.core.log.info(`repaired ${repaired} dangling tool call(s) before resume`, targetKey);
    }
    const s = this.core.stateOf(rec.id, rec.platform);
    if (rec.attachedPlace) {
      if (targetOut) {
        s.sink.point({ kind: "attached", out: targetOut });
        await s.sink.notice(`Resuming ${title} (${short}) after restart…`)
          .catch((e) => this.core.log.warn(`resume notice failed: ${errMsg(e)}`, targetKey));
      } else {
        // Unreachable place (e.g. a deleted Discord channel): run on as a detached session without posting.
        store.detach(rec.id, rec.reportPlace, rec.reportTitle);
        this.core.log.warn(`resume place ${targetKey} is unreachable; continuing detached`, targetKey);
      }
    } else if (targetOut) {
      s.sink.point({ kind: "detached", out: targetOut });
      await s.sink.notice("Resuming after restart…")
        .catch((e) => this.core.log.warn(`resume notice failed: ${errMsg(e)}`, targetKey));
    }
    const place = this.core.placeOf(rec.id);
    const out = targetOut ?? s.sink;
    this.enqueue(s, place, out, prompt, undefined, trigger, ownerText);
  }

  /**
   * Resumes persisted sessions left marked `running = 1` in `rho.db` after a restart or crash.
   * Each session is automatically resumed at most once (crash-loop guard); a second interruption posts a notice
   * instead. With `[runs] auto_resume` off nothing is resumed or posted: the marks are cleared and logged.
   */
  async resumeInterrupted(): Promise<number> {
    const { store, goals } = this.core.o;
    const cutOff = store.runningSessions();
    const activeGoals = goals?.activeGoals() ?? [];
    if (cutOff.length === 0 && activeGoals.length === 0) return 0;
    const shorts = shortIds(store.ids());
    let resumed = 0;
    const seenIds = new Set<string>();
    for (const rec of cutOff) {
      seenIds.add(rec.id);
      const short = shorts.get(rec.id) ?? rec.id;
      const title = rec.title ?? UNTITLED;
      const targetKey = rec.attachedPlace ?? rec.reportPlace;
      const targetOut = this.core.o.outgoingFor(targetKey);
      const off = !this.core.o.runs.autoResume;
      const why = off
        ? "was interrupted by a restart and was not resumed ([runs] auto_resume is off)"
        : rec.resumeCount >= 1 ? "was interrupted twice and was not resumed" : undefined;
      if (why) {
        store.setRunning(rec.id, false);
        store.setResumeCount(rec.id, 0);
        store.setRunOwnerTexts(rec.id, null);
        store.setRunPeer(rec.id, null);
        this.core.o.runStore?.markNotResumed({ sessionId: rec.id }, why);
        const g = goals?.get(rec.id);
        if (g && g.status === "active") goals?.set({ ...g, status: "paused" });
        if (off) this.core.log.info(`session ${short} (${title}) ${why}`, targetKey);
        else this.core.log.warn(`session ${short} (${title}) ${why}`, targetKey);
        if (targetOut && !off) {
          const msg = `${title} (${short}) ${why}.`;
          const send = rec.attachedPlace
            ? (targetOut.notice ? targetOut.notice(msg) : targetOut.reply(msg))
            : targetOut.reply(`**${title}** (${short})\n\n${msg}`);
          await send.catch((e) => this.core.log.warn(`not-resumed notice failed: ${errMsg(e)}`, targetKey));
        }
        continue;
      }

      store.setResumeCount(rec.id, rec.resumeCount + 1);
      await this.prepareResumeRun(rec, short, RESUME_PROMPT, "resume");
      resumed++;
    }

    // Active goals whose prior round ended right as shutdown happened (not in `runningSessions()`) also continue with `auto_resume`.
    if (this.core.o.runs.autoResume) {
      for (const g of activeGoals) {
        if (seenIds.has(g.sessionId)) continue;
        const rec = store.get(g.sessionId);
        if (!rec) {
          goals?.delete(g.sessionId);
          continue;
        }
        const short = shorts.get(rec.id) ?? rec.id;
        const prompt = g.round > 0
          ? goalContinuePrompt(g.round, g.lastVerdict?.replace(/^CONTINUE\s+/, "") ?? "continue working toward the goal", g.text)
          : goalStartPrompt(g.text);
        await this.prepareResumeRun(rec, short, prompt, "goal", g.text);
        resumed++;
      }
    }
    return resumed;
  }

  async shutdown(): Promise<void> {
    this.core.shuttingDown = true;
    for (const set of this.commandAborts.values()) for (const c of [...set]) c.abort();
    const states = [...this.core.sessions.values()];
    for (const s of states) {
      if (s.running) {
        s.stopRequested = true;
        s.interruptedByShutdown = true;
        s.reflectAbort?.abort();
      }
    }
    // The runs' places hear nothing now: the home channels get the one shutdown notice, and a run that will be
    // resumed says so in its place when rho is back.
    await Promise.all(states.map((s) => s.agent?.abort().catch(() => {})));
    await Promise.all(states.map((s) => s.chain));
    await Promise.allSettled([...this.activeBtw.values()]);
    await Promise.all(states.filter((s) => s.persist).map((s) => this.subs.disposeSubagents(s)));
    await Promise.all(states.map((s) => this.core.closeAgent(s)));
  }

  // --- RouterApi: approvals, stop, steer, queue, refresh, compact, model ---

  async approve(place: Place, scope: "once" | "session" | "always", id?: string): Promise<string | void> {
    return this.answerFor(place, scope, id);
  }

  async deny(place: Place, id?: string): Promise<string | void> {
    return this.answerFor(place, "deny", id);
  }

  async undo(place: Place, args: string): Promise<string> {
    const { undo, store } = this.core.o;
    if (undo === undefined) return "Undo is not available.";
    const attached = store.attached(placeId(place));
    return undoCommand({
      store: undo,
      args,
      ...(attached ? { sessionId: attached.id } : {}),
      titleOf: (id) => (id === undefined ? undefined : (store.get(id)?.title ?? undefined)),
    });
  }

  undoChoices(prefix: string): { value: string; label: string }[] {
    const undo = this.core.o.undo;
    if (undo === undefined) return [];
    return undo.list()
      .filter((r) => r.id.startsWith(prefix))
      .slice(0, 20)
      .map((r) => ({ value: r.id, label: `${r.id.slice(0, 8)}  ${r.path}` }));
  }

  private async answerFor(place: Place, choice: ApprovalChoice, id?: string): Promise<string | void> {
    if (this.core.isPeerPlace(placeId(place))) return "Not available to A2A agents.";
    let sid: string | undefined;
    if (id) {
      const r = this.core.byId(id, true);
      if ("error" in r) return r.error;
      sid = r.id;
    } else {
      // The attached session's prompt, or a running subagent's: its subagents' prompts count as its own.
      const here = placeId(place);
      const rec = this.core.o.store.attached(here);
      // A command's install prompt or /btw prompt in a place is asked under its own key.
      const keys = [
        ...(rec ? [rec.id, ...[...(this.core.sessions.get(rec.id)?.subagents ?? [])].map((x) => x.id)] : []),
        btwApprovalKey(place),
        placeApprovalKey(place),
      ];
      const cronKeys = [...this.core.sessions.values()]
        .filter((s) => s.cron && s.place && placeId(s.place) === here)
        .flatMap((s) => [s.id, ...[...s.subagents].map((x) => x.id)]);
      const approvals = this.core.o.approvals;
      sid = keys.find((k) => approvals?.pending(k))
        ?? (approvals?.oldestPending ? approvals.oldestPending(cronKeys) : cronKeys.find((k) => approvals?.pending(k)))
        ?? rec?.id;
    }
    return this.answered(sid ? ((await this.core.o.approvals?.answer(sid, choice)) ?? "nothing") : "nothing");
  }

  private answered(r: AnswerResult): string | void {
    if (r === "nothing") return "Nothing is waiting for approval.";
    if (r === "not-offered") return "This call can only be allowed once or denied.";
  }

  async stop(place: Place, id?: string): Promise<string> {
    let s: SessionState | undefined;
    let stoppedCommand = false;
    if (id) {
      const r = this.core.byId(id, true);
      if ("error" in r) return r.error;
      s = this.core.sessions.get(r.id);
    } else {
      const ctrls = this.commandAborts.get(placeId(place));
      if (ctrls && ctrls.size > 0) {
        for (const c of [...ctrls]) c.abort();
        stoppedCommand = true;
      }
      s = this.core.attachedState(place);
    }
    if (!s) return stoppedCommand ? "Stopped." : "Nothing is running.";
    const text = await this.stopState(s, true);
    return stoppedCommand && text === "Nothing is running." ? "Stopped." : text;
  }

  /**
   * Activity's stop: the live state whose current run is `runId`, stopped exactly as `/stop` stops it.
   * A subagent stops only itself; its parent run is untouched. Undefined when no state is running that run.
   */
  async stopRun(runId: string): Promise<string | undefined> {
    const s = [...this.core.sessions.values()].find((x) => x.runId === runId && x.running);
    if (!s) return undefined;
    return this.stopState(s, s.subagent === undefined);
  }

  /** Stops one state and, when asked, the subagents its run has going. */
  private async stopState(s: SessionState, includeSubagents: boolean): Promise<string> {
    const pausedGoal = this.pauseGoalOnStop(s);
    const runningSubs = includeSubagents ? this.subs.runningSubagents(s) : [];
    const targetRunning = Boolean(s.running || s.agent?.isStreaming);
    if (!targetRunning && runningSubs.length === 0) return pausedGoal ? "Goal paused." : "Nothing is running.";
    if (targetRunning) {
      if (s.subagent) s.subagent.bgStopped = true;
      s.stopRequested = true;
      s.abortRequested = true;
      s.reflectAbort?.abort();
      await s.agent?.abort();
    }
    for (const sub of runningSubs) {
      if (sub.subagent) sub.subagent.bgStopped = true;
      sub.stopRequested = true;
      sub.abortRequested = true;
      sub.reflectAbort?.abort();
      await sub.agent?.abort();
    }
    return pausedGoal ? "Stopped. Goal paused." : "Stopped.";
  }

  private pauseGoalOnStop(s: SessionState): boolean {
    const goals = this.core.o.goals;
    if (!s.persist || !goals) return false;
    const g = goals.get(s.id);
    if (!g || g.status !== "active") return false;
    goals.set({ ...g, status: "paused" });
    this.core.pushSessionStatus(s);
    return true;
  }

  async steer(place: Place, out: Outgoing, text: string): Promise<void> {
    const s = this.core.sessionFor(place);
    if (!s.agent?.isStreaming) {
      this.enqueue(s, place, out, text, undefined, s.pending > 0 ? "queue" : "steer");
      return;
    }
    const stopping = !this.steerable(s, s.agent);
    if (!stopping && (await this.trySteer(s, s.agent, text))) {
      this.core.log.info("steered into the running run", placeId(place));
      this.noteOwnerMessage(s, text);
      await out.ack("steered");
      return;
    }
    this.core.log.info(`queued as the next run (${stopping ? "the run is being stopped" : "pi refused the steer"})`, placeId(place));
    this.enqueue(s, place, out, text, undefined, "queue");
    await out.ack("queued");
  }

  async queue(place: Place, out: Outgoing, text: string): Promise<void> {
    const s = this.core.sessionFor(place);
    const busy = s.pending > 0;
    if (busy) this.core.log.info("queued as the next run (/queue)", placeId(place));
    this.enqueue(s, place, out, text, undefined, "queue");
    if (busy) await out.ack("queued");
  }

  /**
   * Marks every open session (a live agent; not a subagent or install run) to pick up an owner edit before its next
   * run, and returns how many there are. A session with no agent needs nothing: it reads fresh state when it opens.
   * A pending /refresh keeps its report.
   */
  reloadOpenSessions(): number {
    let n = 0;
    for (const s of this.sessions.values()) {
      if (!s.agent || s.isSubagent || s.isInstall) continue;
      if (s.reloadWanted !== "refresh") s.reloadWanted = "edit";
      n++;
    }
    return n;
  }

  /**
   * /refresh: reloads skills and reconnects MCP servers in the place's attached session. With a run
   * going it is queued after the run (never aborts the owner's work), and the reply says so.
   */
  async refresh(place: Place): Promise<string> {
    const s = this.core.attachedState(place);
    if (!s) return NOTHING_LOADED;
    const busy = s.running || s.pending > 0;
    if (busy) {
      s.pending++;
      // The reload happens before the next queued message starts: whichever step of the chain comes first does it.
      s.reloadWanted = "refresh";
      s.chain = s.chain.then(() => this.reloadIfWanted(s)).finally(() => { s.pending--; this.core.pushSessionStatus(s); });
      return "Refreshes when this run ends.";
    }
    try {
      if (!s.agent) return NOTHING_LOADED;
      // Waiting for MCP servers can take seconds; say so first, so the place does not look stuck.
      await s.sink.notice(REFRESHING).catch((e) => this.core.log.warn(`refresh notice failed: ${errMsg(e)}`, this.core.ctx(s)));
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

  private async reloadIfWanted(s: SessionState): Promise<void> {
    const wanted = s.reloadWanted;
    if (!wanted) return;
    s.reloadWanted = false;
    try {
      await s.agent?.reload();
      if (wanted === "refresh" && s.persist && s.agent?.waitForMcp) {
        const report = formatMcpReport(await s.agent.waitForMcp(10_000));
        if (report) await s.sink.notice(`Reloaded skills and MCP servers.\n\n${report}`);
      }
    } catch (e) {
      this.core.log.warn(`refresh failed: ${errMsg(e)}`, this.core.ctx(s));
    }
  }

  async compact(place: Place): Promise<"compacted" | "nothing"> {
    const s = this.core.attachedState(place);
    if (!s) return "nothing";
    // Always on the session's queue: pi's compact() aborts a running prompt, and pi refuses a prompt during compaction.
    s.pending++;
    const done = s.chain.then(() => this.compactNow(s)).finally(() => { s.pending--; this.core.pushSessionStatus(s); });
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
      this.core.log.error(`compact failed: ${errMsg(e)}`, this.core.ctx(s));
      throw e;
    }
  }

  /** Shows, sets or resets the attached session's model; setting one gives the place a session if it has none. */
  async model(place: Place, arg: string): Promise<string> {
    const { store } = this.core.o;
    const primary = this.core.o.defaultRole.primary;
    try {
      if (!arg) {
        const rec = store.attached(placeId(place));
        if (rec?.modelOverride) return `Model: ${rec.modelOverride} (session override)`;
        return `Model: ${this.core.attachedState(place)?.agent?.modelRef ?? refString(primary)}`;
      }
      if (arg === "reset") {
        const rec = store.attached(placeId(place));
        if (rec) {
          await this.core.sessions.get(rec.id)?.agent?.setModel(primary);
          store.setModelOverride(rec.id, null);
        }
        return `Model reset to ${refString(primary)}`;
      }
      const ref = parseModelRef(arg);
      const problem = this.core.o.checkModel?.(arg);
      if (problem) return problem;
      const s = this.core.sessionFor(place);
      await s.agent?.setModel(ref);
      store.setModelOverride(s.id, arg);
      return `Model for this session: ${arg}`;
    } catch (e) {
      return errMsg(e);
    }
  }

  // --- Delegated session operations ---

  offload(place: Place, out: Outgoing): Promise<string> {
    return this.sessionOps.offload(place, out);
  }

  background(place: Place, text: string): Promise<string> {
    return this.sessionOps.background(place, text);
  }

  load(place: Place, out: Outgoing, id: string): Promise<string> {
    return this.sessionOps.load(place, out, id);
  }

  redirect(place: Place, id: string): Promise<string> {
    return this.sessionOps.redirect(place, id);
  }

  sessionList(placeKey: string) {
    return this.sessionOps.sessionList(placeKey);
  }

  listSessions(place: Place): Promise<string> {
    return this.sessionOps.listSessions(place);
  }

  sessionChoices(prefix: string): { value: string; label: string }[] {
    return this.sessionOps.sessionChoices(prefix);
  }

  deleteSession(place: Place, id: string, confirm: boolean): Promise<string> {
    return this.sessionOps.deleteSession(place, id, confirm);
  }

  // --- Delegated views ---

  mcpStatusFor(place: Place): McpStatusSnapshot | undefined {
    return this.views.mcpStatusFor(place);
  }

  statusReport(place: Place): Promise<string> {
    return this.views.statusReport(place);
  }

  contextReport(place: Place): Promise<string> {
    return this.views.contextReport(place);
  }

  /** `/goal`: sets, inspects, clears, or resumes the pinned goal for this place's session. */
  async goal(place: Place, out: Outgoing, args: string): Promise<string> {
    const { store, goals, goal: goalCfg = { maxRounds: 20, maxHours: 4 } } = this.core.o;
    if (!goals) return "Goals are not available here.";
    const key = placeId(place);
    const trimmed = args.trim();

    if (!trimmed) {
      const rec = store.attached(key);
      const g = rec ? goals.get(rec.id) : undefined;
      if (!g) return "No goal set.";
      const maxR = g.maxRounds > 0 ? String(g.maxRounds) : "∞";
      const maxH = g.maxHours > 0 ? `${g.maxHours}h` : "unlimited";
      const elapsed = formatElapsed(Math.max(0, this.core.now() - g.startedAt));
      return [
        `🎯 Goal: ${g.text}`,
        `Round: ${g.round}/${maxR}`,
        `Elapsed: ${elapsed} (budget ${maxH})`,
        `Status: ${g.status}`,
        ...(g.lastVerdict ? [`Last verdict: ${g.lastVerdict}`] : []),
      ].join("\n");
    }

    const lower = trimmed.toLowerCase();
    if (lower === "clear") {
      const rec = store.attached(key);
      if (!rec || !goals.get(rec.id)) return "No goal set.";
      goals.delete(rec.id);
      const s = this.core.sessions.get(rec.id);
      if (s) this.core.pushSessionStatus(s);
      return "🎯 Goal cleared.";
    }

    if (lower === "resume") {
      const rec = store.attached(key);
      const g = rec ? goals.get(rec.id) : undefined;
      if (!rec || !g) return "No goal set.";
      const s = this.core.sessionFor(place);
      const busy = isRunning(s);
      if (g.status === "active") {
        if (busy) return "🎯 Goal is already running.";
        const round = Math.max(1, g.round);
        const prompt = g.round > 0
          ? goalContinuePrompt(round, g.lastVerdict?.replace(/^CONTINUE\s+/, "") ?? "continue working toward the goal", g.text)
          : goalStartPrompt(g.text);
        goals.set({ ...g, round });
        this.core.pushSessionStatus(s);
        this.enqueue(s, place, out, prompt, undefined, "goal", g.text);
        return `🎯 Goal resumed (round ${round}).`;
      }
      const now = this.core.now();
      let maxRounds = g.maxRounds;
      let maxHours = g.maxHours;
      if (g.status === "budget") {
        if (maxRounds > 0 && g.round >= maxRounds) {
          maxRounds = g.round + (goalCfg.maxRounds > 0 ? goalCfg.maxRounds : 20);
        }
        const elapsedMs = Math.max(0, now - g.startedAt);
        if (maxHours > 0 && elapsedMs >= maxHours * 3_600_000) {
          const addH = goalCfg.maxHours > 0 ? goalCfg.maxHours : 4;
          maxHours = Math.round((elapsedMs / 3_600_000 + addH) * 100) / 100;
        }
      }
      if (busy) {
        goals.set({ ...g, maxRounds, maxHours, status: "active" });
        this.core.pushSessionStatus(s);
        return "🎯 Goal resumed; it will be judged when this run finishes.";
      }
      const nextRound = g.round > 0 ? g.round + 1 : 1;
      goals.set({ ...g, maxRounds, maxHours, round: nextRound, status: "active" });
      this.core.pushSessionStatus(s);
      const note = g.lastVerdict?.replace(/^(?:CONTINUE|BLOCKED)\s+/, "") ?? "continue working toward the goal";
      const prompt = nextRound === 1 && g.round === 0
        ? goalStartPrompt(g.text)
        : goalContinuePrompt(nextRound, note, g.text);
      this.enqueue(s, place, out, prompt, undefined, "goal", g.text);
      return `🎯 Goal resumed (round ${nextRound}${maxRounds > 0 ? `/${maxRounds}` : ""}).`;
    }

    let rest = trimmed;
    let maxRounds = goalCfg.maxRounds;
    let maxHours = goalCfg.maxHours;
    while (true) {
      const rm = /^rounds=(\S+)(?:\s+([\s\S]*))?$/i.exec(rest);
      if (rm) {
        if (!/^\d+$/.test(rm[1]!)) return "Usage: /goal [rounds=N] [hours=N] <text> | clear | resume";
        maxRounds = Number(rm[1]);
        rest = (rm[2] ?? "").trim();
        continue;
      }
      const hm = /^hours=(\S+)(?:\s+([\s\S]*))?$/i.exec(rest);
      if (hm) {
        if (!/^\d+(?:\.\d+)?$/.test(hm[1]!)) return "Usage: /goal [rounds=N] [hours=N] <text> | clear | resume";
        maxHours = Number(hm[1]);
        rest = (hm[2] ?? "").trim();
        continue;
      }
      break;
    }
    if (!rest) return "Usage: /goal [rounds=N] [hours=N] <text> | clear | resume";

    const s = this.core.sessionFor(place);
    const busy = isRunning(s);
    const now = this.core.now();
    const record: GoalRecord = {
      sessionId: s.id,
      text: rest,
      maxRounds,
      maxHours,
      round: busy ? 0 : 1,
      startedAt: now,
      status: "active",
      lastVerdict: null,
    };
    goals.set(record);
    this.core.pushSessionStatus(s);
    this.enqueue(s, place, out, goalStartPrompt(rest), undefined, "goal", rest);
    const maxR = maxRounds > 0 ? String(maxRounds) : "∞";
    const maxH = maxHours > 0 ? `${maxHours}h` : "unlimited";
    return busy
      ? `🎯 Goal set (starts after current run; budget ${maxR} rounds, ${maxH}): ${rest}`
      : `🎯 Goal started (round 1/${maxR}, budget ${maxH}): ${rest}`;
  }

  /** `/learn [focus]`: turns what worked in this place's session into a skill, then reloads skills. */
  async learn(place: Place, out: Outgoing, focus: string): Promise<string> {
    const key = placeId(place);
    const rec = this.core.o.store.attached(key);
    if (!rec) return NOTHING_TO_LEARN;
    const live = this.core.sessions.get(rec.id);
    const hasLiveMessages = (live?.agent?.contextSnapshot().messages.length ?? 0) > 0;
    if (!hasLiveMessages) {
      const file = live?.agent?.sessionFile ?? rec.file;
      if (!file || !(await hasSessionMessages(file))) return NOTHING_TO_LEARN;
    }

    const s = this.core.sessionFor(place);
    const cleanFocus = focus.replace(/[\r\n]+/g, " ").trim();
    const ownerText = cleanFocus ? `/learn ${cleanFocus}` : "/learn";
    this.enqueue(s, place, out, learnPrompt(focus), undefined, "queue", ownerText);
    // Set reloadWanted inside the chained step so it runs after the learn run, not before it.
    s.pending++;
    s.chain = s.chain
      .then(() => {
        s.reloadWanted = "refresh";
        return this.reloadIfWanted(s);
      })
      .finally(() => {
        s.pending--;
        this.core.pushSessionStatus(s);
      });
    return "📚 Learning from this conversation…";
  }

  /**
   * `/btw <question>`: snapshots the attached session's live context into an ephemeral in-memory agent
   * with read-only tools only, leaving any active run and the session transcript untouched.
   */
  async btw(place: Place, out: Outgoing, question: string, signal?: AbortSignal): Promise<string> {
    const key = placeId(place);
    if (this.activeBtw.has(key)) return "Already answering a /btw.";
    const { store, approvals, openBtw, runs } = this.core.o;
    const rec = store.attached(key);
    if (!rec) return "No active session.";
    if (!openBtw) return "Side questions (/btw) are not available here.";

    // The session may have no live agent (idle close, restart); open it like a run would, but only inside the
    // promise: the one-per-place guard must be set before any await, or two /btw calls would both open agents.
    const s = this.core.stateOf(rec.id, rec.platform);
    const approvalKey = btwApprovalKey(place);
    const role = rec.modelOverride && !s.usedFallback ? undefined : "default";
    const peer = this.core.isPeerPlace(key);
    let btwAgent: Agent | undefined;
    const onAbort = () => { void btwAgent?.abort(); };
    const promise = (async () => {
      if (signal?.aborted) return renderReply({ kind: "aborted" });
      signal?.addEventListener("abort", onAbort, { once: true });
      approvals?.beginRun(approvalKey, {
        out,
        runId: crypto.randomUUID(),
        ownerText: peer ? "" : question,
        attended: true,
        sessionId: s.id,
        ...(peer ? { ownerMessages: [], peerRequest: { from: `a2a:${place.key}`, text: question } } : {}),
      });
      let cancelLimit: (() => void) | undefined;
      let abandoned = false;
      // The run bound is a real deadline, not only an abort: a model call or an open that ignores it must still
      // turn into an error reply instead of leaving the owner with silence.
      let deadline: Promise<never> | undefined;
      if (runs.maxMinutes > 0) {
        const timeout = Promise.withResolvers<never>();
        cancelLimit = this.core.after(() => {
          abandoned = true;
          void btwAgent?.abort();
          timeout.reject(new Error(`/btw did not finish within ${runs.maxMinutes} minutes`));
        }, runs.maxMinutes * 60_000);
        deadline = timeout.promise;
      }
      const body = (async () => {
        const { agent } = await this.core.ensureAgent(s, this.core.o.defaultRole);
        if (signal?.aborted || abandoned) return renderReply({ kind: "aborted" });
        const snapshot = agent.btwSnapshot();
        btwAgent = await openBtw({
          sessionId: s.id,
          platform: place.platform,
          place: () => place,
          model: snapshot.model,
          sink: out,
          approvalKey,
          snapshot,
          usageContext: () => ({
            source: "btw",
            sessionId: s.id,
            ...(role ? { role } : {}),
          }),
        });
        if (signal?.aborted || abandoned) {
          await btwAgent.abort();
          return renderReply({ kind: "aborted" });
        }
        const prompt = `[Side question (/btw) — answer concisely using the conversation context and available read-only tools; do not attempt to modify files or continue the main task]\n\n${question}`;
        const res = await btwAgent.prompt(prompt, undefined, {
          onTurnEnd: (n) => {
            if (runs.maxTurns > 0 && n >= runs.maxTurns) void btwAgent?.abort();
          },
        });
        const reply = replyFromMessages(res.assistantMessages);
        if (reply.kind === "aborted") return renderReply(reply);
        return `💬 btw\n\n${renderReply(reply)}`;
      })();
      try {
        return await (deadline ? Promise.race([body, deadline]) : body);
      } finally {
        cancelLimit?.();
        signal?.removeEventListener("abort", onAbort);
        approvals?.endRun(approvalKey);
        // Teardown must not hold the answer: a slow close (or a model call that ignores abort) would otherwise
        // leave the owner with silence after the /btw already has its text.
        const closing = btwAgent;
        btwAgent = undefined;
        if (closing) {
          void closing.dispose().catch((e) => this.core.log.warn(`btw dispose failed: ${errMsg(e)}`, key));
        }
      }
    })();

    this.activeBtw.set(key, promise);
    try {
      return await promise;
    } finally {
      if (this.activeBtw.get(key) === promise) this.activeBtw.delete(key);
    }
  }

  sessionInfo(place: Place, id: string): Promise<string> {
    return this.views.sessionInfo(place, id);
  }

  status(placeKey: string): StatusView {
    return this.views.status(placeKey);
  }

  history(placeKey: string): Promise<HistoryEntry[] | undefined> {
    return this.views.history(placeKey);
  }
}
