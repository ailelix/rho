import type { ImageContent } from "@earendil-works/pi-ai";
import { Database } from "bun:sqlite";
import type { Agent, RunEvents } from "../src/engine/agent.ts";
import type { Outgoing } from "../src/gateway/platform.ts";
import type { ModelRef } from "../src/models/ref.ts";
import { openDb, PlaceStore } from "../src/store/db.ts";

type Msg = Agent["messages"][number];
type Script = (agent: FakeAgent, text: string, events?: RunEvents) => Promise<void> | void;

const refString = (r: ModelRef) => `${r.provider}/${r.model}${r.level ? `:${r.level}` : ""}`;
const assistant = (text: string, stopReason = "stop"): Msg => ({ role: "assistant", content: [{ type: "text", text }], stopReason });

/** A scripted Agent. Each prompt() consumes the next script; with none left it replies "ok". */
export class FakeAgent implements Agent {
  sessionFile: string | undefined = "/virtual/session.jsonl";
  isStreaming = false;
  readonly messages: Msg[] = [];
  modelRef = "fake/model";
  tokens: number | null = null;
  readonly prompts: string[] = [];
  readonly steered: string[] = [];
  readonly models: string[] = [];
  aborted = 0;
  compacted = 0;
  disposed = false;
  setModelError: Error | undefined;
  compactError: Error | undefined;
  private readonly scripts: Script[] = [];
  private onAbort: (() => void) | undefined;
  private abortRequested = false;

  script(s: Script): this { this.scripts.push(s); return this; }
  replyWith(text: string): this { return this.script((a) => { a.messages.push(assistant(text)); }); }
  failWith(msg: string): this { return this.script((a) => { a.messages.push({ role: "assistant", content: [], stopReason: "error", errorMessage: msg }); }); }
  addsNothing(): this { return this.script(() => {}); }

  /** Keeps the next prompt streaming until released (or aborted). */
  hold(): { release(text: string): void } {
    let release!: (text: string | null) => void;
    const gate = new Promise<string | null>((r) => { release = r; });
    this.script(async (a) => {
      a.onAbort = () => release(null);
      const text = await gate;
      a.onAbort = undefined;
      a.messages.push(text === null ? assistant("", "aborted") : assistant(text));
    });
    return { release: (text) => release(text) };
  }

  /**
   * Fires onToolStart + onTurnEnd for turns 1..n. Like pi, abort() does not end the loop: the
   * text message is already pushed, and an aborted run ends with an EMPTY aborted assistant message.
   */
  turns(n: number, tool = "bash", args: unknown = {}, text = "done"): this {
    return this.script((a, _t, events) => {
      a.messages.push(assistant(text));
      for (let i = 1; i <= n && !a.abortRequested; i++) {
        events?.onToolStart?.(tool, args);
        events?.onTurnEnd?.(i);
      }
      if (a.abortRequested) a.messages.push(assistant("", "aborted"));
    });
  }

  async prompt(text: string, _images?: ImageContent[], events?: RunEvents): Promise<void> {
    this.prompts.push(text);
    this.abortRequested = false;
    this.isStreaming = true;
    this.messages.push({ role: "user", content: text });
    try {
      const s = this.scripts.shift() ?? ((a) => { a.messages.push(assistant("ok")); });
      await s(this, text, events);
    } finally {
      this.isStreaming = false;
    }
  }
  async steer(text: string): Promise<void> { this.steered.push(text); }
  async abort(): Promise<void> { this.aborted++; this.abortRequested = true; this.onAbort?.(); }
  async setModel(ref: ModelRef): Promise<void> {
    if (this.setModelError) throw this.setModelError;
    this.models.push(refString(ref));
    this.modelRef = refString(ref);
  }
  contextTokens(): number | null { return this.tokens; }
  async compact(): Promise<void> {
    if (this.compactError) throw this.compactError;
    this.compacted++;
  }
  dispose(): void { this.disposed = true; }
}

export interface Recorder extends Outgoing {
  replies: string[];
  progressLines: string[];
  acks: string[];
  finished: boolean[];
  typings: number;
  /** Replies block until release() is called. */
  blockReplies(): { release(): void };
}

export function recorder(): Recorder {
  let gate: Promise<void> | undefined;
  const r = {
    replies: [] as string[],
    progressLines: [] as string[],
    acks: [] as string[],
    finished: [] as boolean[],
    typings: 0,
    async reply(text: string) { if (gate) await gate; r.replies.push(text); },
    async typing() { r.typings++; },
    async progress(line: string) { r.progressLines.push(line); },
    async finishProgress(ok: boolean) { r.finished.push(ok); },
    async ack(kind: "steered" | "queued") { r.acks.push(kind); },
    async attach() {},
    blockReplies() {
      let open!: () => void;
      gate = new Promise<void>((res) => { open = res; });
      return { release: () => { gate = undefined; open(); } };
    },
  };
  return r as unknown as Recorder;
}

export function memStore(): PlaceStore {
  return new PlaceStore(openDb(":memory:") as Database);
}
