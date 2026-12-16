import type { ImageContent } from "@earendil-works/pi-ai";
import type { Agent } from "../engine/agent.ts";
import type { LiveSubagentInfo } from "../engine/extensions.ts";
import type { ResolvedRole } from "../models/roles.ts";
import { newSessionId, resolveId, shortIds } from "./ids.ts";
import { subagentReport } from "./internal-prompts.ts";
import { placeId, type Outgoing, type Place } from "./platform.ts";
import {
  errMsg,
  isRunning,
  TYPING_MS,
  type RouterCore,
  type RunInput,
  type RunResult,
  type SessionState,
  type SubagentOptions,
  type Trigger,
} from "./router-core.ts";

/** What the approval run is told when a background subagent's report wakes or steers its parent session. */
const SUBAGENT_WAKE_NOTE = "(Notification from a background subagent, not a direct message from the user.)";

export interface SubagentRunOps {
  runLoop(s: SessionState, o: RunInput): Promise<RunResult>;
  steerable(s: SessionState, agent: Agent): boolean;
  trySteer(s: SessionState, agent: Agent, text: string, images?: ImageContent[]): Promise<boolean>;
  enqueue(s: SessionState, place: Place, out: Outgoing, text: string, images: ImageContent[] | undefined, trigger: Trigger, ownerText?: string): void;
}

export class RouterSubagents {
  constructor(private readonly core: RouterCore, private readonly ops: SubagentRunOps) {}

  /**
   * A subagent for a slash command: there is no parent run, so a transient parent stands in for the place;
   * the subagent's prompts follow `out`, where the command came from.
   */
  runSubagentAt(place: Place, out: Outgoing, task: string, role: string, o?: SubagentOptions): Promise<string> {
    const id = newSessionId();
    const parent = this.core.newState(id, id.slice(0, 8), place.platform, false, () => ({ kind: "attached", out }));
    parent.place = place;
    this.core.commandRuns.add(parent);
    // The parent's sink follows a mode and so never types; the command's own out keeps the place showing the run is alive.
    const typing = () => {
      try { out.typing().catch((e) => this.core.log.debug(`typing failed: ${errMsg(e)}`, this.core.ctx(parent))); } catch { /* best effort */ }
    };
    typing();
    const typingTimer = setInterval(typing, TYPING_MS);
    return this.runSubagent(parent, task, role, o).finally(() => {
      clearInterval(typingTimer);
      this.core.commandRuns.delete(parent);
      this.core.pushStatus(placeId(place));
    });
  }

  /** The subagents of command runs in flight at a place. */
  commandSubagents(placeKey: string): SessionState[] {
    return [...this.core.commandRuns]
      .filter((p) => p.place && placeId(p.place) === placeKey)
      .flatMap((p) => this.runningSubagents(p));
  }

  /** Subagents of `s` that are currently executing a run (excludes idle resumable ones). */
  runningSubagents(s: SessionState): SessionState[] {
    return [...s.subagents].filter((sub) => isRunning(sub));
  }

  /** Live (running or idle/resumable) subagents of `sessionId`, for the on-demand prompt section. */
  subagentInfos(sessionId: string): LiveSubagentInfo[] {
    const s = this.core.sessions.get(sessionId);
    if (!s) return [];
    return [...s.subagents].map((sub) => ({
      short: sub.short,
      running: isRunning(sub),
      task: sub.subagent?.task ?? "",
    }));
  }

  async disposeSubagents(parent: SessionState): Promise<void> {
    const subs = [...parent.subagents];
    parent.subagents.clear();
    for (const sub of subs) {
      this.core.sessions.delete(sub.id);
      await this.core.closeAgent(sub);
    }
  }

  /** A subagent starting or ending changes its place's status: the attached session's, or the command's place. */
  pushParentStatus(parent: SessionState): void {
    if (parent.persist) this.core.pushSessionStatus(parent);
    else if (this.core.commandRuns.has(parent) && parent.place) this.core.pushStatus(placeId(parent.place));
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
  async spawnSubagent(parent: SessionState, task: string, role: string, background = false, cwd?: string): Promise<string> {
    if (background && !parent.persist) {
      throw new Error("Background subagents are not available in cron tasks; run without background: true.");
    }
    const started = await this.launchSubagent(parent, task, role, background, undefined, cwd);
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

    if (isRunning(sub)) {
      if (sub.agent && this.ops.steerable(sub, sub.agent) && (await this.ops.trySteer(sub, sub.agent, message))) {
        this.core.o.approvals?.noteDelegatedMessage?.(sub.id, message);
        return `Steered subagent ${sub.short}.`;
      }
      const queued = this.enqueueSubagentTurn(parent, sub, message, true);
      void queued.catch((e) => this.core.log.error(`queued subagent turn failed: ${errMsg(e)}`, this.core.ctx(sub)));
      return `Queued for subagent ${sub.short}.`;
    }

    const cont = this.enqueueSubagentTurn(parent, sub, message, background);
    if (background) {
      void cont.catch((e) => this.core.log.error(`background subagent continuation failed: ${errMsg(e)}`, this.core.ctx(sub)));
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
    cwd?: string,
  ): Promise<{ short: string; done: Promise<string> }> {
    if (!this.core.o.openSubagent) throw new Error("subagents are not available in this session.");
    const acpName = role.startsWith("acp:") ? role.slice(4) : undefined;
    if (cwd !== undefined && acpName === undefined) throw new Error("cwd is only supported for acp: subagents.");
    if (acpName !== undefined) {
      if (!this.core.o.openAcp || !this.core.o.acpAgents?.().includes(acpName)) {
        throw new Error(`No ACP agent "${acpName}". Configured ACP agents: ${this.core.o.acpAgents?.().join(", ") || "none"}.`);
      }
    }
    // An ACP agent brings its own model; the role exists only to satisfy the subagent record and the run loop
    // (which never calls setModel on success).
    const resolved = acpName !== undefined
      ? { primary: { provider: "acp", model: acpName }, fallback: [] }
      : this.core.o.roles?.get(role);
    if (!resolved) throw new Error(`No role "${role}".`);
    if (o?.signal?.aborted) throw new Error("The install was stopped.");

    const id = newSessionId();
    const keepable = parent.persist && !o?.install && !this.core.commandRuns.has(parent);
    const liveSubs = [...this.core.sessions.values()].filter((x) => !x.persist && x.subagent).map((x) => x.id);
    const short = shortIds([...this.core.o.store.ids(), ...liveSubs, id]).get(id)!;
    // Its sink follows the parent's mode live, so its prompts go wherever the parent's do, labelled with it.
    const s = this.core.newState(id, short, parent.platform, false, () => parent.sink.mode);
    s.isSubagent = !o?.install;
    s.isInstall = Boolean(o?.install);
    s.roleName = role;
    if (acpName !== undefined) s.acp = acpName;
    if (cwd !== undefined) s.acpCwd = cwd;
    if (parent.peerRequest) s.peerRequest = parent.peerRequest;
    s.cronEntryId = parent.cronEntryId;
    s.parentSessionId = this.core.ownerSessionId(parent);
    if (!o?.install && !this.core.commandRuns.has(parent)) {
      const label = task.replace(/\s+/g, " ").trim();
      s.subagent = {
        parent,
        role: resolved,
        task: label.length > 80 ? `${label.slice(0, 79)}…` : label,
        background,
        bgStopped: false,
      };
    }
    this.core.sessions.set(id, s);
    parent.subagents.add(s);
    this.core.refreshShorts();

    const runTurn = async (): Promise<string> => {
      try {
        return await this.runSubagentTurn(parent, s, task, resolved, background, o);
      } finally {
        if (!keepable) {
          parent.subagents.delete(s);
          this.core.sessions.delete(id);
          await this.core.closeAgent(s);
        }
      }
    };

    const done = runTurn();
    s.chain = done.then(() => {}, () => {});
    if (background) {
      void done.catch((e) => this.core.log.error(`background subagent failed: ${errMsg(e)}`, this.core.ctx(s)));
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
        s.agent = s.acp
          ? await this.core.o.openAcp!(s.acp, {
            approvalKey: s.id,
            progress: (line) => this.emitDetail(parent, line, s.short),
            ...(s.acpCwd ? { cwd: s.acpCwd } : {}),
          })
          : await this.core.o.openSubagent!(
            this.core.request(s, () => (parent.persist ? this.core.placeOf(parent.id) : parent.place!), undefined, resolved.primary),
            parent,
            o,
          );
      }
      const liveOwner = this.core.o.approvals?.ownerMessagesOf?.(parent.id);
      // A subagent inherits its parent's owner words, attended or not: a cron parent's entry body is the owner's.
      const inheritedOwner = liveOwner && liveOwner.length > 0 ? liveOwner : [...parent.runOwnerMessages];
      const peerRequest = parent.peerRequest ?? s.peerRequest;
      result = await this.ops.runLoop(s, {
        text,
        role: resolved,
        attended: parent.attended,
        ...(parent.cron ? { cron: parent.cron } : {}),
        ...(parent.preGrants ? { preGrants: parent.preGrants } : {}),
        trigger: "subagent",
        ownerText: "",
        ownerMessages: inheritedOwner,
        delegatedText: text,
        ...(peerRequest ? { peerRequest } : {}),
        subagentShort: s.short,
        skipReflect: true,
        onDetail: (line) => this.emitDetail(parent, line),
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
      if (background && !this.core.shuttingDown && !s.subagent?.bgStopped) {
        await this.notifyParentOfSubagent(parent, s, result, thrown);
      }
    }
  }

  /**
   * One detail line from a subagent, wherever its parent shows progress. A persisted parent's own run may have
   * ended (Discord closed its progress message), so only the TUI keeps appending then.
   */
  private emitDetail(parent: SessionState, line: string, prefix?: string): void {
    if (this.core.o.runs.progress !== "detailed") return;
    const m = parent.sink.mode;
    if (m?.kind !== "attached") return;
    if (parent.persist && !parent.running && parent.platform !== "tui") return;
    const text = prefix ? `${prefix} ${line}` : line;
    void m.out.detail?.(text).catch((e) => this.core.log.warn(`detail progress failed: ${errMsg(e)}`, this.core.ctx(parent)));
  }

  private async notifyParentOfSubagent(
    parent: SessionState,
    sub: SessionState,
    result: RunResult | undefined,
    thrown: unknown,
  ): Promise<void> {
    if (!parent.persist) return;
    const msg = thrown !== undefined
      ? subagentReport(sub.short, { failed: errMsg(thrown) })
      : subagentReport(sub.short, { outcome: result?.outcome ?? "done", rendered: result?.rendered ?? "" });
    const note = `${SUBAGENT_WAKE_NOTE}\n\n${msg}`;
    // A wake run inside an A2A session keeps the peer provenance: it is still work the peer's request started.
    if (!parent.peerRequest && sub.peerRequest) parent.peerRequest = sub.peerRequest;
    if (parent.agent && this.ops.steerable(parent, parent.agent)) {
      if (await this.ops.trySteer(parent, parent.agent, msg)) {
        this.core.o.approvals?.noteNonOwnerContext?.(parent.id, note);
        return;
      }
    }
    const place = this.core.placeOf(parent.id);
    const out = this.core.o.outgoingFor(placeId(place)) ?? parent.sink;
    parent.lastActive = this.core.now();
    this.ops.enqueue(parent, place, out, msg, undefined, "subagent", note);
  }
}
