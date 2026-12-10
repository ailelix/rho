import { rmSync } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { HistoryEntry } from "./history.ts";
import { newSessionId, shortIds } from "./ids.ts";
import { placeId, type Outgoing, type Place } from "./platform.ts";
import {
  errMsg,
  isRunning,
  UNTITLED,
  type RouterCore,
  type SessionState,
  type Trigger,
} from "./router-core.ts";
import type { RouterViews } from "./views.ts";

export interface SessionOpsDeps {
  enqueue(s: SessionState, place: Place, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string): void;
  runningSubagents(s: SessionState): SessionState[];
  disposeSubagents(parent: SessionState): Promise<void>;
}

export class RouterSessionOps {
  constructor(
    private readonly core: RouterCore,
    private readonly views: RouterViews,
    private readonly deps: SessionOpsDeps,
  ) {}

  /** Points the session's sink at where it reports, headed; its short and title are read when used. */
  pointDetached(s: SessionState): void {
    const r = this.core.o.store.get(s.id);
    const out = r && this.core.o.outgoingFor(r.reportPlace);
    if (!out) {
      this.core.log.warn("no way to post to the report place", this.core.ctx(s));
      return;
    }
    s.sink.point({ kind: "detached", out });
  }

  /** Points the session's sink at the place it is attached to, by its Router id, for a run that started elsewhere. */
  pointAttached(s: SessionState, key: string): void {
    const out = this.core.o.outgoingFor(key);
    if (!out) {
      this.core.log.warn("no way to post to the attached place", this.core.ctx(s));
      return;
    }
    s.sink.point({ kind: "attached", out });
  }

  /**
   * /new: the place's session is detached and keeps running (its reply and approval prompts come here, headed),
   * and the place starts fresh. It keeps its grants and model override.
   */
  async offload(place: Place, _out: Outgoing): Promise<string> {
    const s = await this.detachCurrent(place);
    if (!s) return "Started a fresh session.";
    return `Detached ${this.core.o.store.get(s.id)?.title ?? UNTITLED} (${s.short}). Your next message starts a fresh session.`;
  }

  /** Detaches the place's session, if any, reporting here; it keeps running. Returns it. */
  async detachCurrent(place: Place): Promise<SessionState | undefined> {
    const { store } = this.core.o;
    const key = placeId(place);
    const rec = store.attached(key);
    if (!rec) return undefined;
    const s = this.core.stateOf(rec.id, rec.platform);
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
  async finishDetached(s: SessionState, runOut: Outgoing | undefined): Promise<void> {
    if (!runOut) return;
    try {
      await runOut.progress(`↪ Detached (${s.short}).`);
      await runOut.finishProgress(true);
    } catch (e) {
      this.core.log.warn(`progress finish failed: ${errMsg(e)}`, this.core.ctx(s));
    }
  }

  /** A detached session that runs `text` and reports to this place. */
  async background(place: Place, text: string): Promise<string> {
    const { store } = this.core.o;
    const key = placeId(place);
    const id = newSessionId();
    store.create({ id, platform: place.platform, attachedPlace: null, attachedTitle: null, reportPlace: key, reportTitle: place.title, now: this.core.now() });
    this.core.refreshShorts();
    const s = this.core.stateOf(id, place.platform);
    this.pointDetached(s);
    this.deps.enqueue(s, place, s.sink, text, undefined, "message");
    return `Started ${s.short} in the background; its reply will come here.`;
  }

  /**
   * Attaches a stored session to this place, with its pending prompt; the place's own session is detached and
   * the session's old place told.
   */
  async load(place: Place, out: Outgoing, id: string): Promise<string> {
    const { store, approvals } = this.core.o;
    const r = this.core.byId(id);
    if ("error" in r) return r.error;
    const key = placeId(place);
    const rec = store.get(r.id)!;
    if (rec.attachedPlace === key) return "That session is already loaded here.";
    const s = this.core.stateOf(rec.id, rec.platform);
    const title = rec.title ?? UNTITLED;
    const here = this.core.o.outgoingFor(key) ?? out;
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
      const oldOut = this.core.o.outgoingFor(rec.attachedPlace);
      await oldOut?.reply(`↪ ${title} (${s.short}) moved to ${place.title}.`)
        .catch((e) => this.core.log.warn(`move notice failed: ${errMsg(e)}`, rec.attachedPlace!));
    }
    const hist = here.history !== undefined || !here.showsHistory
      ? (await this.views.sessionHistory(rec.id)) ?? []
      : [];
    if (s.agent && s.platform !== place.platform) {
      if (isRunning(s)) s.reopenAfterRun = true;
      else await this.core.closeAgent(s);
    }
    s.platform = place.platform;
    here.history?.(hist);
    if (rec.attachedPlace) this.core.pushStatus(rec.attachedPlace);
    this.core.pushStatus(key);
    let text = `Loaded ${title} (${s.short}) here.`;
    if (old && isRunning(old)) text += ` ${store.get(old.id)?.title ?? UNTITLED} (${old.short}) keeps running in the background.`;
    if (!here.history && !here.showsHistory) {
      const recap = formatResumeRecap(hist);
      if (recap) text += `\n\n${recap}`;
    }
    return text;
  }

  /** Makes this place the report place of a running detached session. */
  async redirect(place: Place, id: string): Promise<string> {
    const { store } = this.core.o;
    const r = this.core.byId(id);
    if ("error" in r) return r.error;
    const rec = store.get(r.id)!;
    const s = this.core.sessions.get(rec.id);
    const short = shortIds(store.ids()).get(rec.id) ?? rec.id;
    if (!isRunning(s)) return `${short} is not running; use /session load ${short} to bring it here.`;
    if (rec.attachedPlace) return `${rec.title ?? UNTITLED} (${short}) is attached to ${rec.attachedTitle ?? rec.reportTitle}; use /session load ${short}.`;
    const key = placeId(place);
    if (!this.core.o.outgoingFor(key)) return "rho cannot post in this chat.";
    const prev = s!.sink.mode;
    store.setReport(rec.id, key, place.title);
    this.pointDetached(s!);
    try {
      await this.core.o.approvals?.move(rec.id, s!.sink, `↪ Moved to ${place.title}.`);
      // A running subagent's sink follows the parent's, now pointed here.
      for (const sub of s!.subagents) await this.core.o.approvals?.move(sub.id, sub.sink, `↪ Moved to ${place.title}.`);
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
    wherePlace: string | null;
    attachedHere: boolean;
    detached: boolean;
    running: boolean;
    turns: number;
    lastActive: number;
  }[] {
    const recs = this.core.o.store.recent(20);
    const shorts = shortIds(this.core.o.store.ids());
    return recs.map((r) => {
      const s = this.core.sessions.get(r.id);
      return {
        id: r.id,
        short: shorts.get(r.id) ?? r.id,
        title: r.title ?? UNTITLED,
        where: this.views.whereText(r, placeKey),
        wherePlace: r.attachedPlace,
        attachedHere: r.attachedPlace === placeKey,
        detached: r.attachedPlace === null,
        running: isRunning(s),
        turns: s?.turns ?? 0,
        lastActive: r.lastActive,
      };
    });
  }

  async listSessions(place: Place): Promise<string> {
    const rows = this.sessionList(placeId(place));
    if (rows.length === 0) return "No sessions yet.";
    const now = this.core.now();
    return rows.map((r) => [
      r.short, r.title, r.where, this.views.stateText(this.core.sessions.get(r.id)), age(now - r.lastActive),
    ].join("  ")).join("\n");
  }

  /** For autocomplete: "<short>  <title>" per recent session, newest first. */
  sessionChoices(prefix: string): { value: string; label: string }[] {
    const shorts = shortIds(this.core.o.store.ids());
    return this.core.o.store.recent(20)
      .filter((r) => r.id.startsWith(prefix))
      .map((r) => { const short = shorts.get(r.id) ?? r.id; return { value: short, label: `${short}  ${r.title ?? UNTITLED}` }; });
  }

  async deleteSession(place: Place, id: string, confirm: boolean): Promise<string> {
    const { store } = this.core.o;
    const r = this.core.byId(id);
    if ("error" in r) return r.error;
    const rec = store.get(r.id)!;
    const s = this.core.sessions.get(rec.id);
    const short = s?.short ?? shortIds(store.ids()).get(rec.id) ?? rec.id;
    const title = rec.title ?? UNTITLED;
    if (!confirm) return `Delete ${title} (${short})? This cannot be undone. Send /session delete ${short} confirm to delete it.`;
    if (isRunning(s) || (s && this.deps.runningSubagents(s).length > 0)) return `${title} (${short}) is running; /stop ${short} first.`;
    if (s) {
      await this.deps.disposeSubagents(s);
      await this.core.closeAgent(s);
      this.core.sessions.delete(rec.id);
    }
    if (rec.file) {
      rmSync(rec.file, { force: true });
      this.core.o.approvals?.clearSession(rec.file);
    }
    store.delete(rec.id);
    this.core.o.plans?.delete(rec.id);
    this.core.o.goals?.delete(rec.id);
    this.core.refreshShorts();
    // The place it was attached to now has none; the place the command came from is told by message().
    if (rec.attachedPlace && rec.attachedPlace !== placeId(place)) this.core.pushStatus(rec.attachedPlace);
    return `Deleted ${title} (${short}).`;
  }
}

/** "now" under a minute, then minutes, hours, days. */
function age(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.floor(h / 24)}d ago`;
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
