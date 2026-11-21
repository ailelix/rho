import type { ImageContent } from "@earendil-works/pi-ai";
import { existsSync } from "node:fs";
import { cronApprovalKey, type AnswerResult, type ApprovalControl } from "../approval/service.ts";
import type { Agent, RunMessage } from "../engine/agent.ts";
import type { RhoConfig } from "../config/load.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { parseModelRef, type ModelRef } from "../models/ref.ts";
import type { ResolvedRole } from "../models/roles.ts";
import type { PlaceStore, TitleStore } from "../store/db.ts";
import type { Titler } from "../tui/title.ts";
import type { Reflector } from "../reflect/reflect.ts";
import { shouldReflect } from "../reflect/reflect.ts";
import { asideLine, type Verdict } from "../reflect/verdict.ts";
import { buildView, type RunItem, type RunView } from "../reflect/view.ts";
import { plainApprovalAnswer, type CommandRegistry, type RouterApi } from "./commands.ts";
import { placeId, type ApprovalChoice, type Gateway, type Outgoing, type Place } from "./platform.ts";
import { progressLine } from "./progress.ts";
import { renderReply, replyFromMessages, type Reply } from "./reply.ts";

export interface RouterOptions {
  store: PlaceStore;
  /**
   * approvalKey names the approval run the session's tool calls belong to; a place's own sessions use the place
   * (the default), an unattended run its own key, so the two never share prompts, grants or denials.
   */
  open(place: Place, sessionFile: string | undefined, modelOverride: string | null, out: Outgoing, approvalKey?: string): Promise<Agent>;
  defaultRole: ResolvedRole;
  /** Task triggers run on this role; serve passes [roles] cron (which defaults to @default). */
  cronRole?: ResolvedRole;
  runs: RhoConfig["runs"];
  sessions: RhoConfig["sessions"];
  commands: CommandRegistry;
  approvals?: ApprovalControl;
  /** Describes images as text for agents whose model cannot see them. */
  describeImages?(images: ImageContent[]): Promise<string>;
  agentSeesImages?(agent: Agent): boolean;
  /** Why a `/model` argument cannot be used (error text), or undefined when it can; checked even with no agent open. */
  checkModel?(ref: string): string | undefined;
  /** Names the run's session once, after its first successful run; never delays the reply. */
  titler?: Titler;
  /** The stored title per place and session file. */
  titles?: TitleStore;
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

interface PlaceState {
  place: Place;
  agent: Agent | undefined;
  chain: Promise<void>;
  pending: number;
  running: boolean;
  /** /stop (or /new, or shutdown) asked to stop the current run. */
  stopRequested: boolean;
  /** rho asked pi to abort the current run (a stop or a limit); pi keeps streaming until it settles. */
  abortRequested: boolean;
  out: Outgoing | undefined;
  lastActive: number;
}

const TYPING_MS = 8000;
/** What started a run, for the log: a message on an idle place, /steer on an idle place, or input that waited its turn. */
type Trigger = "message" | "steer" | "queue" | "cron";
/** What the approval run is told when the owner replies to a cron output; the output itself is never shown to it. */
const CRON_REPLY_NOTE = "(The owner is replying to an earlier cron trigger's output, not shown here.)";
const RESTART_NOTICE = "rho is restarting; this run was interrupted.";
const refString = (r: ModelRef) => `${r.provider}/${r.model}${r.level ? `:${r.level}` : ""}`;
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** A place without a PlaceState: an unattended run has no state of its own to review against. */
const placeStateFor = (place: Place): { place: Place } => ({ place });

export class Router implements Gateway, RouterApi {
  private readonly places = new Map<string, PlaceState>();
  private readonly now: () => number;
  private readonly after: (fn: () => void, ms: number) => () => void;
  private readonly log: Logger;
  private shuttingDown = false;

  constructor(private readonly o: RouterOptions) {
    this.now = o.now ?? Date.now;
    this.after = o.after ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
    this.log = o.log ?? defaultLog;
  }

  private state(place: Place): PlaceState {
    const k = placeId(place);
    let s = this.places.get(k);
    if (!s) {
      s = { place, agent: undefined, chain: Promise.resolve(), pending: 0, running: false, stopRequested: false, abortRequested: false, out: undefined, lastActive: this.now() };
      this.places.set(k, s);
    }
    return s;
  }

  /** The platform's viewer went away: the run's pending approval settles as stopped. */
  endRun(place: Place): void {
    this.o.approvals?.endRun(placeId(place));
  }

  async answerApproval(id: string, choice: ApprovalChoice): Promise<boolean> {
    return (await this.o.approvals?.answerById(id, choice)) ?? false;
  }

  /**
   * A run nobody is watching: a cron task. It gets its own fresh session, opened for this trigger and disposed
   * afterwards, so it never shares the place's agent, chain, approval run or session file with the owner's
   * conversation; `attended: false` applies plan 3's unattended approval rules, plus the entry's pre-grants.
   */
  async unattended(place: Place, out: Outgoing, text: string, preGrants: string[], triggerId: string = crypto.randomUUID()): Promise<string> {
    const ctx = cronApprovalKey(placeId(place), triggerId);
    // A task trigger runs on the cron role (spec: "The `cron` role serves task triggers"), with its fallback chain.
    const role = this.o.cronRole ?? this.o.defaultRole;
    const agent = await this.o.open(place, undefined, refString(role.primary), out, ctx);
    const collected: RunMessage[] = [];
    const transcript: RunItem[] = [];
    let turns = 0;
    const quiet = {
      reply: async () => {}, typing: async () => {}, progress: async () => {}, finishProgress: async () => {},
      ack: async () => {}, attach: async () => {}, approval: out.approval.bind(out),
    };
    this.o.approvals?.beginRun(ctx, { out: quiet, ownerText: text, attended: false, preGrants });
    let replyText: string;
    let cancelLimit: (() => void) | undefined;
    try {
      // The same limits as an attended run (spec: "Task triggers have the same limits"): the stop is
      // posted, so the entry's output says why the work ended early.
      const { runs } = this.o;
      let limitNote: string | undefined;
      let stop = false;
      const atLimit = (note: string) => {
        if (limitNote) return;
        limitNote = note;
        stop = true;
        void agent.abort();
      };
      if (runs.maxMinutes > 0) {
        cancelLimit = this.after(() => atLimit(`⏹️ Stopped: reached ${runs.maxMinutes} minutes.`), runs.maxMinutes * 60_000);
      }
      let turnBase = 0;
      const promptOnce = async (t: string) => {
        const r = await agent.prompt(t, undefined, {
          onTurnEnd: (n) => {
            turns = turnBase + n;
            if (runs.maxTurns > 0 && turns >= runs.maxTurns) atLimit(`⏹️ Stopped: reached ${runs.maxTurns} turns.`);
          },
          onToolStart: (tool, args) => { transcript.push({ tool, args }); },
          onToolEnd: (tool, args, result) => {
            const last = [...transcript].reverse().find((i) => i.tool === tool && i.result === undefined);
            if (last) last.result = result; else transcript.push({ tool, args, result });
          },
        });
        collected.push(...r.assistantMessages);
        turnBase = turns;
      };
      await promptOnce(text);
      let reply = replyFromMessages(collected);
      for (let i = 0; reply.kind === "error" && !limitNote && i < role.fallback.length; i++) {
        const next = role.fallback[i]!;
        try {
          await agent.setModel(next);
        } catch (e) {
          this.log.warn(`fallback ${refString(next)} skipped: ${errMsg(e)}`, ctx);
          continue;
        }
        await promptOnce(`The previous model failed (${reply.message}). Continue the task.`);
        reply = replyFromMessages(collected);
      }
      // pi ends an aborted run with an empty aborted message; show the last message that has text.
      let body = reply.kind === "text" ? reply.text : renderReply(reply);
      if (limitNote) {
        const msgs = collected.map((m) => ({ ...m, stopReason: undefined }));
        for (let i = msgs.length - 1; i >= 0; i--) {
          const one = replyFromMessages([msgs[i]!]);
          if (one.kind === "text") { body = one.text; break; }
        }
      }
      // A cron run is a run: with reflect configured it is reviewed like any other, before the scheduler posts it.
      if (reply.kind === "text" && !stop && this.o.reflect) {
        const decided = await this.review(placeStateFor(place), agent, text, reply.text, transcript, turns, this.o.reflect);
        if (decided?.revised) body = renderReply({ kind: "text", text: decided.revised });
        else if (decided?.aside) body = `${body}\n\n${decided.aside}`;
      }
      replyText = limitNote ? `${body}\n\n${limitNote}` : body;
    } finally {
      cancelLimit?.();
      this.o.approvals?.endRun(ctx);
      await agent.dispose().catch((e) => this.log.warn(`could not close the cron session: ${errMsg(e)}`, ctx));
    }
    return replyText;
  }

  async message(place: Place, out: Outgoing, text: string, images?: ImageContent[], quoted?: string): Promise<void> {
    const m = this.o.commands.match(text);
    if (m) {
      this.log.info(`command /${m.command.name}`, placeId(place));
      try {
        const r = await m.command.run({ place, out, args: m.args, router: this });
        if (r) await out.reply(r);
      } catch (e) {
        await out.reply(renderReply({ kind: "error", message: errMsg(e) }));
      }
      return;
    }
    const approvals = this.o.approvals;
    if (approvals?.pending(placeId(place))) {
      const choice = plainApprovalAnswer(text);
      // "nothing" means the prompt settled (timeout, stop) between the check and the answer: keep the text as input.
      if (choice && (await approvals.answer(placeId(place), choice)) !== "nothing") return;
    }
    const s = this.state(place);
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
      this.enqueue(s, out, text, images, waiting ? "queue" : "message", ownerText);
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
          this.o.approvals?.noteOwnerMessage(placeId(place), ownerText);
          await out.ack("steered");
          return;
        }
        why = this.steerable(s, agent) ? "pi refused the steer" : s.abortRequested ? "the run is being stopped" : "the run ended meanwhile";
        ({ text, images } = p);
      }
    }
    this.log.info(`queued as the next run (${why})`, placeId(place));
    this.enqueue(s, out, text, images, "queue", ownerText);
    await out.ack("queued");
  }

  /**
   * Whether input can still join the place's running run. A run rho asked to abort keeps streaming until
   * pi settles, and pi's abort() keeps its steering queue for the next run, so such input becomes a new run.
   */
  private steerable(s: PlaceState, agent: Agent): boolean {
    return s.agent === agent && agent.isStreaming && !s.abortRequested;
  }

  /** Steers the running run; false when pi refuses (for example an extension command), so the caller queues instead. */
  private async trySteer(s: PlaceState, agent: Agent, text: string, images?: ImageContent[]): Promise<boolean> {
    try {
      await agent.steer(text, images);
      return true;
    } catch (e) {
      this.log.warn(`steer refused, queueing instead: ${errMsg(e)}`, placeId(s.place));
      return false;
    }
  }

  /** For an agent that cannot see images: describe them, append the description to the text, drop the images. */
  private async prepare(s: PlaceState, agent: Agent, text: string, images?: ImageContent[]): Promise<{ text: string; images?: ImageContent[] }> {
    const { describeImages, agentSeesImages } = this.o;
    if (!images?.length || !describeImages || !agentSeesImages || agentSeesImages(agent)) return { text, images };
    let note: string;
    try {
      note = await describeImages(images);
    } catch (e) {
      this.log.warn(`image description failed: ${errMsg(e)}`, placeId(s.place));
      note = `[Images could not be described: ${errMsg(e)}]`;
    }
    return { text: text ? `${text}\n\n${note}` : note };
  }

  private enqueue(s: PlaceState, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string): void {
    s.pending++;
    s.chain = s.chain
      .then(() => this.run(s, out, text, images, trigger, ownerText === undefined ? {} : { ownerText }))
      .catch((e) => this.log.error(`run crashed: ${errMsg(e)}`, placeId(s.place)))
      .finally(() => { s.pending--; });
  }

  async whenIdle(place: Place): Promise<void> {
    const s = this.places.get(placeId(place));
    if (!s) return;
    for (;;) {
      const c = s.chain;
      await c;
      if (s.chain === c) return;
    }
  }

  private async run(
    s: PlaceState,
    out: Outgoing,
    text: string,
    images: ImageContent[] | undefined,
    trigger: Trigger,
    o: { attended?: boolean; preGrants?: string[]; collect?: RunMessage[]; ownerText?: string } = {},
  ): Promise<void> {
    if (this.shuttingDown) return;
    const ctx = placeId(s.place);
    const started = this.now();
    this.log.info(`run start (trigger: ${trigger})`, ctx);
    s.running = true;
    s.stopRequested = false;
    s.abortRequested = false;
    s.out = out;
    this.o.approvals?.beginRun(ctx, {
      out, ownerText: o.ownerText ?? text, attended: o.attended ?? true, ...(o.preGrants?.length ? { preGrants: o.preGrants } : {}),
    });
    const { runs, sessions, store } = this.o;
    const sendFailed = (what: string) => (e: unknown) => this.log.warn(`${what} failed: ${errMsg(e)}`, ctx);
    const typing = () => {
      // Typing is best effort and repeats every few seconds, so its failures are only debug lines.
      try { out.typing().catch((e) => this.log.debug(`typing failed: ${errMsg(e)}`, ctx)); } catch { /* best effort */ }
    };
    typing();
    const typingTimer = setInterval(typing, TYPING_MS);
    let cancelLimit: (() => void) | undefined;
    let ok = false;
    let turns = 0;
    let outcome = "failed";
    try {
      const rec = store.get(placeId(s.place));
      if (!s.agent) {
        const file = rec?.sessionFile && existsSync(rec.sessionFile) ? rec.sessionFile : undefined;
        s.agent = await this.o.open(s.place, file, rec?.modelOverride ?? null, out);
      }
      const agent = s.agent;
      ({ text, images } = await this.prepare(s, agent, text, images));

      let limitNote: string | undefined;
      let lastTool = "";
      let lastArgs: unknown;
      const transcript: RunItem[] = [];
      const events = {
        onToolStart: (tool: string, args: unknown) => { lastTool = tool; lastArgs = args; transcript.push({ tool, args }); },
        onToolEnd: (tool: string, args: unknown, result: string) => {
          // The reflect view pairs a call with its result; a call whose result never came stays resultless.
          const last = [...transcript].reverse().find((i) => i.tool === tool && i.result === undefined);
          if (last) last.result = result;
          else transcript.push({ tool, args, result });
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
            if (runs.maxTurns > 0 && turns >= runs.maxTurns && !limitNote) {
              limitNote = `⏹️ Stopped: reached ${runs.maxTurns} turns.`;
              s.abortRequested = true;
              void agent.abort();
            }
            if (runs.progressEvery > 0 && turns % runs.progressEvery === 0) {
              out.progress(progressLine(turns, runs.maxTurns, lastTool, lastArgs)).catch(sendFailed("progress update"));
            }
          },
        });
        said.push(...r.assistantMessages);
        o.collect?.push(...r.assistantMessages);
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
        const chain = this.o.defaultRole.fallback;
        for (let i = 0; reply.kind === "error" && !limitNote && i < chain.length; i++) {
          if (s.stopRequested) { reply = { kind: "aborted" }; break; }
          const next = chain[i]!;
          try {
            await agent.setModel(next);
          } catch (e) {
            // An unusable fallback (no key, say) is skipped; the notice keeps the last real model error.
            this.log.warn(`fallback ${refString(next)} skipped: ${errMsg(e)}`, placeId(s.place));
            continue;
          }
          usedFallback = true;
          await promptOnce(`The previous model failed (${reply.message}). Continue the task.`);
          reply = replyFromMessages(said);
        }
      }
      if (usedFallback) {
        // The fallback is for this run only; later runs start on the session's own model.
        const override = store.get(placeId(s.place))?.modelOverride;
        await agent.setModel(override ? parseModelRef(override) : this.o.defaultRole.primary)
          .catch((e) => this.log.warn(`could not restore model: ${errMsg(e)}`, placeId(s.place)));
      }

      // Reflect: a second model reads the run and may force one revision, before anything is posted.
      let aside: string | undefined;
      if (reply.kind === "text" && this.o.reflect && !limitNote && !s.stopRequested) {
        const cfg = this.o.reflect;
        const decided = await this.review(s, agent, text, reply.text, transcript, turns, cfg);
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
      ok = reply.kind === "text" && !limitNote;
      outcome = limitNote ? "limit" : reply.kind;
      // A run stopped by /stop (or /new) ends silently: the command itself replies. An unattended run's
      // caller posts the result itself, so the reply is not sent from here.
      const stoppedByRequest = reply.kind === "aborted" && s.stopRequested && !limitNote;
      if (!this.shuttingDown && !stoppedByRequest && o.collect === undefined) await out.reply(rendered);
      cancelLimit?.();
      cancelLimit = undefined;
      await out.finishProgress(ok).catch(sendFailed("progress finish"));
      if (agent.sessionFile) store.setSession(placeId(s.place), agent.sessionFile);
      if (ok && reply.kind === "text" && agent.sessionFile) this.nameSession(s, agent.sessionFile, text, reply.text);
      const tokens = agent.contextTokens();
      if (sessions.compactAtTokens > 0 && tokens !== null && tokens > sessions.compactAtTokens) {
        await agent.compact().catch((e) => this.log.warn(`compact failed: ${errMsg(e)}`, placeId(s.place)));
      }
    } catch (e) {
      outcome = "failed";
      this.log.error(`run failed: ${errMsg(e)}`, placeId(s.place));
      try {
        await out.reply(renderReply({ kind: "error", message: errMsg(e) }));
        await out.finishProgress(false);
      } catch (e2) {
        this.log.error(`could not report run failure: ${errMsg(e2)}`, placeId(s.place));
      }
    } finally {
      this.o.approvals?.endRun(ctx);
      clearInterval(typingTimer);
      cancelLimit?.();
      s.running = false;
      s.lastActive = this.now();
      this.log.info(`run end: ${turns} turns, ${outcome}, ${this.now() - started} ms`, ctx);
    }
  }

  /**
   * Reviews one run's reply. Returns the aside to post and, when the reviewer forced it, the revised text.
   * A reviewer that throws or a revision that fails leaves the reply as the agent wrote it.
   */
  private async review(
    s: { place: Place }, agent: Agent, ownerText: string, reply: string, transcript: RunItem[], turns: number,
    cfg: NonNullable<RouterOptions["reflect"]>,
  ): Promise<{ aside?: string; revised?: string } | undefined> {
    const ctx = placeId(s.place);
    if (!shouldReflect({ reply, toolCalls: transcript.length, failed: false, stopped: false })) return undefined;
    try {
      const view = buildView({
        ownerText, reply, items: transcript, turns, maxChars: cfg.maxChars, withheld: cfg.withheld,
      });
      const verdict = await cfg.reflector.review(view);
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
   * Asks the title role for the session's name, once per session file. It runs on the place's chain, so it
   * never delays the reply and never overlaps the next run, and any failure only logs.
   */
  private nameSession(s: PlaceState, sessionFile: string, ownerText: string, reply: string): void {
    const { titler, titles } = this.o;
    if (!titler || !titles) return;
    const key = placeId(s.place);
    if (titles.get(key, sessionFile) !== undefined) return;
    s.chain = s.chain.then(async () => {
      const title = await titler.title({ ownerText, reply });
      if (title === undefined) return;
      titles.set(key, sessionFile, title);
      s.out?.sessionTitle?.(title);
      this.log.info(`session title: ${title}`, key);
    }).catch((e) => this.log.warn(`could not name the session: ${errMsg(e)}`, key));
  }

  /** Closes agents idle for longer than idle_dispose_minutes; their places reopen the session on the next message. */
  async sweepIdle(): Promise<void> {
    const minutes = this.o.sessions.idleDisposeMinutes;
    if (minutes <= 0) return;
    const closing: Promise<void>[] = [];
    for (const s of this.places.values()) {
      if (!s.agent || s.pending > 0 || s.running) continue;
      if (this.now() - s.lastActive > minutes * 60_000) {
        this.log.info(`closed idle agent (idle over ${minutes} min)`, placeId(s.place));
        closing.push(this.closeAgent(s));
      }
    }
    await Promise.all(closing);
  }

  /** Detaches the place's agent first, so a message meanwhile opens a fresh one, then closes it. */
  private async closeAgent(s: PlaceState): Promise<void> {
    const agent = s.agent;
    s.agent = undefined;
    await agent?.dispose().catch((e) => this.log.warn(`closing the agent failed: ${errMsg(e)}`, placeId(s.place)));
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const states = [...this.places.values()];
    for (const s of states) if (s.running) s.stopRequested = true;
    await Promise.all(states.filter((s) => s.running && s.out).map((s) =>
      s.out!.reply(RESTART_NOTICE).catch((e) => this.log.warn(`restart notice failed: ${errMsg(e)}`, placeId(s.place)))));
    await Promise.all(states.map((s) => s.agent?.abort().catch(() => {})));
    await Promise.all(states.map((s) => s.chain));
    await Promise.all(states.map((s) => this.closeAgent(s)));
  }

  // --- RouterApi ---

  async newSession(place: Place): Promise<void> {
    const s = this.state(place);
    await this.stop(place);
    await this.whenIdle(place);
    const file = this.o.store.get(placeId(place))?.sessionFile ?? s.agent?.sessionFile;
    this.o.store.setSession(placeId(place), null);
    this.o.store.setModelOverride(placeId(place), null);
    await this.closeAgent(s);
    if (file) this.o.approvals?.clearSession(file);
  }

  async approve(place: Place, scope: "once" | "session" | "always"): Promise<string | void> {
    return this.answered(await this.o.approvals?.answer(placeId(place), scope) ?? "nothing");
  }

  async deny(place: Place): Promise<string | void> {
    return this.answered(await this.o.approvals?.answer(placeId(place), "deny") ?? "nothing");
  }

  private answered(r: AnswerResult): string | void {
    if (r === "nothing") return "Nothing is waiting for approval.";
    if (r === "not-offered") return "This call can only be allowed once or denied.";
  }

  async stop(place: Place): Promise<boolean> {
    const s = this.places.get(placeId(place));
    if (!s || !(s.running || s.agent?.isStreaming)) return false;
    s.stopRequested = true;
    s.abortRequested = true;
    await s.agent?.abort();
    return true;
  }

  async steer(place: Place, out: Outgoing, text: string): Promise<void> {
    const s = this.state(place);
    if (!s.agent?.isStreaming) {
      this.enqueue(s, out, text, undefined, s.pending > 0 ? "queue" : "steer");
      return;
    }
    const stopping = !this.steerable(s, s.agent);
    if (!stopping && (await this.trySteer(s, s.agent, text))) {
      this.log.info("steered into the running run", placeId(place));
      this.o.approvals?.noteOwnerMessage(placeId(place), text);
      await out.ack("steered");
      return;
    }
    this.log.info(`queued as the next run (${stopping ? "the run is being stopped" : "pi refused the steer"})`, placeId(place));
    this.enqueue(s, out, text, undefined, "queue");
    await out.ack("queued");
  }

  async queue(place: Place, out: Outgoing, text: string): Promise<void> {
    const s = this.state(place);
    const busy = s.pending > 0;
    if (busy) this.log.info("queued as the next run (/queue)", placeId(place));
    this.enqueue(s, out, text, undefined, "queue");
    if (busy) await out.ack("queued");
  }

  async compact(place: Place): Promise<"compacted" | "nothing"> {
    const s = this.places.get(placeId(place));
    if (!s) return "nothing";
    // Always on the place's queue: pi's compact() aborts a running prompt, and pi refuses a prompt during compaction.
    s.pending++;
    const done = s.chain.then(() => this.compactNow(s));
    s.chain = done.then(() => {}, () => {}).finally(() => { s.pending--; });
    return done;
  }

  private async compactNow(s: PlaceState): Promise<"compacted" | "nothing"> {
    if (!s.agent) return "nothing";
    try {
      await s.agent.compact();
      return "compacted";
    } catch (e) {
      if (/nothing to compact|already compacted/i.test(errMsg(e))) return "nothing";
      this.log.error(`compact failed: ${errMsg(e)}`, placeId(s.place));
      throw e;
    }
  }

  async model(place: Place, arg: string): Promise<string> {
    const key = placeId(place);
    const s = this.state(place);
    const primary = this.o.defaultRole.primary;
    try {
      if (!arg) {
        const override = this.o.store.get(key)?.modelOverride;
        return override ? `Model: ${override} (session override)` : `Model: ${s.agent?.modelRef ?? refString(primary)}`;
      }
      if (arg === "reset") {
        await s.agent?.setModel(primary);
        this.o.store.setModelOverride(key, null);
        return `Model reset to ${refString(primary)}`;
      }
      const ref = parseModelRef(arg);
      const problem = this.o.checkModel?.(arg);
      if (problem) return problem;
      await s.agent?.setModel(ref);
      this.o.store.setModelOverride(key, arg);
      return `Model for this session: ${arg}`;
    } catch (e) {
      return errMsg(e);
    }
  }
}
