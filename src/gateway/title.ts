import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelRef } from "../models/ref.ts";
import { findModel } from "../models/runtime.ts";
import type { UsageSink } from "../store/usage.ts";

/** A short name for the session the run started in. Never throws: any failure leaves the title unset. */
export interface Titler {
  title(input: { ownerText: string; reply: string }, signal?: AbortSignal, o?: { sessionId?: string }): Promise<string | undefined>;
}

const MAX_TITLE = 60;

const SYSTEM_PROMPT = `You name conversations. The user sent a message and the agent replied. Answer with a title of at most six words that says what the conversation is about: no quotes, no trailing period, no preamble.`;

/** C0 and C1 control characters and DEL; whitespace among them is made a space first. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * The model's text as a title: first line, Markdown stripped, trimmed, at most 60 characters. Control characters
 * are dropped: a title is drawn in terminals and lists, and an escape in it would be obeyed there.
 */
export function titleFrom(text: string): string | undefined {
  const first = text.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "";
  const plain = first
    .replace(/^#+\s*/, "")
    .replace(/[*`]/g, "")
    .replace(/^[-•]\s*/, "")
    .replace(/\s+/g, " ")
    .replace(CONTROL, "")
    .trim()
    .replace(/^["'“”]|["'“”]$/g, "")
    .replace(/\.$/, "")
    .trim();
  if (!plain) return undefined;
  if (plain.length <= MAX_TITLE) return plain;
  const cut = plain.slice(0, MAX_TITLE);
  // Never split a surrogate pair: a lone high surrogate would be an invalid string.
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

type Complete = (model: Model<any>, context: Context, signal?: AbortSignal) => Promise<AssistantMessage>;

/** Asks the title role's model for a title, once per session. A timeout, an error or a stop reason gives undefined. */
export class RoleTitler implements Titler {
  constructor(
    private readonly runtime: ModelRuntime,
    private readonly ref: ModelRef | (() => ModelRef | undefined),
    private readonly complete: Complete = (m, c, signal) => runtime.completeSimple(m, c, { signal }),
    private readonly timeoutMs = 20_000,
    private readonly onUsage?: UsageSink,
  ) {}

  async title(input: { ownerText: string; reply: string }, signal?: AbortSignal, o?: { sessionId?: string }): Promise<string | undefined> {
    const ref = typeof this.ref === "function" ? this.ref() : this.ref;
    if (!ref) return undefined;
    const timeout = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const model = findModel(this.runtime, ref);
      const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      const timedOut = Promise.withResolvers<never>();
      timer = setTimeout(() => {
        timedOut.reject(new Error(`no title within ${this.timeoutMs} ms`));
        timeout.abort();
      }, this.timeoutMs);
      const user = [
        "The user's message:",
        input.ownerText.slice(0, 2000),
        "",
        "The agent's reply:",
        input.reply.slice(0, 2000),
      ].join("\n");
      const call = this.complete(
        model,
        { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() }] },
        combined,
      );
      call.catch(() => {});
      const msg = await Promise.race([call, timedOut.promise]);
      if (msg.usage) {
        this.onUsage?.({
          provider: msg.provider ?? model.provider,
          model: msg.model ?? model.id,
          source: "title",
          role: "title",
          sessionId: o?.sessionId ?? null,
          usage: msg.usage,
          modelPricing: model,
        });
      }
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        throw new Error(msg.errorMessage ?? `title model ${msg.stopReason}`);
      }
      return titleFrom(msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join(""));
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
