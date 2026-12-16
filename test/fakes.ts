import type { ImageContent } from "@earendil-works/pi-ai";
import { Database } from "bun:sqlite";
import type { Agent, RunEvents } from "../src/engine/agent.ts";
import type { BtwSnapshot, ContextSnapshot, ContextToolInput } from "../src/engine/context.ts";
import type { McpStatusSnapshot } from "../src/mcp/transport.ts";
import type { ApprovalView } from "../src/approval/view.ts";
import type { Outgoing, StatusView } from "../src/gateway/platform.ts";
import { parseModelRef, type ModelRef } from "../src/models/ref.ts";
import { GoalStore, openDb, PlanStore, SessionStore } from "../src/store/db.ts";

type Msg = { role: string; content?: unknown; stopReason?: string; errorMessage?: string };
type Script = (agent: FakeAgent, text: string, events?: RunEvents, signal?: AbortSignal) => Promise<void> | void;

const refString = (r: ModelRef) => `${r.provider}/${r.model}${r.level ? `:${r.level}` : ""}`;
const assistant = (text: string, stopReason = "stop"): Msg => ({ role: "assistant", content: [{ type: "text", text }], stopReason });

/** A scripted Agent. Each prompt() consumes the next script; with none left it replies "ok". */
export class FakeAgent implements Agent {
  sessionFile: string | undefined = "/virtual/session.jsonl";
  isStreaming = false;
  /** The context. Like pi's, a script may rewrite it (see compactsThenReplies); emit() adds to it. */
  readonly messages: Msg[] = [];
  modelRef = "fake/model";
  tokens: number | null = null;
  window: number | null = null;
  systemSections: Record<string, string> = {};
  activeTools: ContextToolInput[] = [];
  deferredTools = 0;
  readonly prompts: string[] = [];
  readonly steered: string[] = [];
  readonly models: string[] = [];
  aborted = 0;
  compacted = 0;
  compacting = false;
  private compactGate: Promise<void> | undefined;
  disposed = false;
  setModelError: Error | undefined;
  steerError: Error | undefined;
  /** setModel throws these, by "provider/model" ref. */
  readonly refusedModels = new Map<string, Error>();
  compactError: Error | undefined;
  private readonly scripts: Script[] = [];
  private onAbort: (() => void) | undefined;
  private abortCtrl: AbortController | undefined;
  private abortRequested = false;
  private run: Msg[] | undefined;

  /** Appends a message to the context; an assistant message also counts as this run's, as with pi's message_end. */
  emit(m: Msg): void {
    this.messages.push(m);
    if (m.role === "assistant") this.run?.push(m);
  }

  script(s: Script): this { this.scripts.push(s); return this; }
  replyWith(text: string): this { return this.script((a) => { a.emit(assistant(text)); }); }
  failWith(msg: string): this { return this.script((a) => { a.emit({ role: "assistant", content: [], stopReason: "error", errorMessage: msg }); }); }
  addsNothing(): this { return this.script(() => {}); }

  /** Like pi compacting inside prompt(): the context becomes a summary, shorter than before the run. */
  compactContext(): void {
    this.messages.splice(0, this.messages.length, { role: "compactionSummary", content: "summary" });
  }
  compactsThenReplies(text: string): this { return this.script((a) => { a.compactContext(); a.emit(assistant(text)); }); }

  /** Keeps the next prompt streaming until released (or aborted). */
  hold(): { release(text: string): void } {
    let release!: (text: string | null) => void;
    const gate = new Promise<string | null>((r) => { release = r; });
    this.script(async (a) => {
      a.onAbort = () => release(null);
      const text = await gate;
      a.onAbort = undefined;
      a.emit(text === null ? assistant("", "aborted") : assistant(text));
    });
    return { release: (text) => release(text) };
  }

  /** Keeps the next prompt streaming even after abort(), as pi does until the run settles; settle() ends it aborted. */
  slowAbort(): { settle(): void } {
    let settle!: () => void;
    const gate = new Promise<void>((r) => { settle = r; });
    this.script(async (a) => { await gate; a.emit(assistant("", "aborted")); });
    return { settle: () => settle() };
  }

  /**
   * Fires onToolStart + onTurnEnd for turns 1..n. Like pi, abort() does not end the loop: the
   * text message is already pushed, and an aborted run ends with an EMPTY aborted assistant message.
   */
  turns(n: number, tool = "bash", args: unknown = {}, text = "done"): this {
    return this.script((a, _t, events) => {
      a.emit(assistant(text));
      for (let i = 1; i <= n && !a.abortRequested; i++) {
        events?.onToolStart?.(tool, args);
        events?.onTurnEnd?.(i);
      }
      if (a.abortRequested) a.emit(assistant("", "aborted"));
    });
  }

  async prompt(text: string, _images?: ImageContent[], events?: RunEvents) {
    if (this.compacting) throw new Error("Cannot submit a prompt while compaction is in progress. Wait for compaction to finish and retry.");
    this.prompts.push(text);
    this.abortRequested = false;
    this.isStreaming = true;
    const run: Msg[] = [];
    this.run = run;
    this.messages.push({ role: "user", content: text });
    const ctrl = new AbortController();
    this.abortCtrl = ctrl;
    try {
      const s = this.scripts.shift() ?? ((a) => { a.emit(assistant("ok")); });
      await s(this, text, events, ctrl.signal);
    } finally {
      this.abortCtrl = undefined;
      this.isStreaming = false;
      this.run = undefined;
    }
    return { assistantMessages: run };
  }
  async steer(text: string): Promise<void> {
    if (this.steerError) throw this.steerError;
    this.steered.push(text);
  }
  async abort(): Promise<void> { this.aborted++; this.abortRequested = true; this.abortCtrl?.abort(); this.onAbort?.(); }
  async setModel(ref: ModelRef): Promise<void> {
    if (this.setModelError) throw this.setModelError;
    const refused = this.refusedModels.get(`${ref.provider}/${ref.model}`);
    if (refused) throw refused;
    this.models.push(refString(ref));
    this.modelRef = refString(ref);
  }
  contextTokens(): number | null { return this.tokens; }
  contextWindow(): number | null { return this.window; }
  contextSnapshot(fallbackWindow?: number | null): ContextSnapshot {
    return {
      tokens: this.tokens,
      contextWindow: this.window ?? fallbackWindow ?? null,
      systemSections: this.systemSections,
      activeTools: this.activeTools,
      deferredTools: this.deferredTools,
      messages: this.messages,
    };
  }
  btwSnapshot(): BtwSnapshot {
    const systemPrompt = Object.values(this.systemSections).filter(Boolean).join("\n\n");
    return {
      systemPrompt,
      messages: structuredClone(this.messages),
      model: parseModelRef(this.modelRef),
    };
  }
  /** Keeps the next compact() running until released. */
  holdCompact(): { release(): void } {
    let release!: () => void;
    this.compactGate = new Promise<void>((r) => { release = r; });
    return { release: () => release() };
  }
  async compact(): Promise<void> {
    if (this.compactError) throw this.compactError;
    this.compacting = true;
    try {
      await this.compactGate;
    } finally {
      this.compacting = false;
      this.compactGate = undefined;
    }
    this.compacted++;
  }
  reloaded = 0;
  reloadError: Error | undefined;
  mcpStatus: McpStatusSnapshot | undefined;
  waitForMcp: ((timeoutMs?: number) => Promise<McpStatusSnapshot>) | undefined;
  async reload(): Promise<void> { if (this.reloadError) throw this.reloadError; this.reloaded++; }
  /** Like pi's, closing takes a while (it settles the run and lets extensions shut down); disposed is set at the end. */
  async dispose(): Promise<void> {
    await new Promise((r) => setTimeout(r, 1));
    this.disposed = true;
  }
}

export interface Recorder extends Outgoing {
  replies: string[];
  progressLines: string[];
  detailLines: string[];
  acks: string[];
  finished: boolean[];
  typings: number;
  approvals: ApprovalView[];
  settled: string[];
  statuses: StatusView[];
  secretCalls: string[];
  /** Replies block until release() is called. */
  blockReplies(): { release(): void };
}

export function recorder(): Recorder {
  let gate: Promise<void> | undefined;
  const r = {
    replies: [] as string[],
    progressLines: [] as string[],
    detailLines: [] as string[],
    acks: [] as string[],
    finished: [] as boolean[],
    typings: 0,
    approvals: [] as ApprovalView[],
    settled: [] as string[],
    statuses: [] as StatusView[],
    secretCalls: [] as string[],
    status(view: StatusView) { r.statuses.push(view); },
    async secret(name: string) { r.secretCalls.push(name); return "from-recorder"; },
    async reply(text: string) { if (gate) await gate; r.replies.push(text); },
    async typing() { r.typings++; },
    async progress(line: string) { r.progressLines.push(line); },
    async detail(line: string) { r.detailLines.push(line); },
    async finishProgress(ok: boolean) { r.finished.push(ok); },
    async ack(kind: "steered" | "queued") { r.acks.push(kind); },
    async attach() {},
    async approval(view: ApprovalView) {
      r.approvals.push(view);
      return { settle: async (outcome: string) => { r.settled.push(outcome); } };
    },
    blockReplies() {
      let open!: () => void;
      gate = new Promise<void>((res) => { open = res; });
      return { release: () => { gate = undefined; open(); } };
    },
  };
  return r as unknown as Recorder;
}

export function memSessions(): SessionStore {
  return new SessionStore(openDb(":memory:") as Database);
}

export function memPlans(): PlanStore {
  return new PlanStore(openDb(":memory:") as Database);
}

export function memGoals(): GoalStore {
  return new GoalStore(openDb(":memory:") as Database);
}
