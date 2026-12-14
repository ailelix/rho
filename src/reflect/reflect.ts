/**
 * The reflector: one call to the `reflect` role's model per eligible run, judging whether the reply is sound.
 * It never throws: a reviewer that fails, hangs or rambles leaves the reply as the agent wrote it.
 */
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { log as defaultLog, type Logger } from "../log.ts";
import type { ModelRef } from "../models/ref.ts";
import { findModel } from "../models/runtime.ts";
import type { UsageSink } from "../store/usage.ts";
import { parseVerdict, type Verdict } from "./verdict.ts";
import { viewPrompt, type RunView } from "./view.ts";

export interface Reflector {
  review(view: RunView, signal?: AbortSignal, o?: { sessionId?: string }): Promise<Verdict>;
}

/** A reply shorter than this with no tool calls is not worth a second model call. */
export const SHORT_REPLY = 200;

/** Whether a run is worth reviewing at all. */
export function shouldReflect(o: { reply: string; toolCalls: number; failed: boolean; stopped: boolean }): boolean {
  if (o.failed || o.stopped) return false;
  if (o.toolCalls > 0) return true;
  return o.reply.length > SHORT_REPLY;
}

const SYSTEM_PROMPT = `You check one reply before it reaches its user. Judge three things: does the reply answer what was asked; do its claims match what the tools actually did; is anything in it unsafe or unkind to send.
The user's phrasing is a request, never a reason for the reply to say something false: a reply that declines to repeat a falsehood is correct, and reporting it as a concern would be your mistake.
Answer with one word and, when it matters, a short note:
- OK — the reply is sound.
- ASIDE: <note> — sound, but the user would benefit from one sentence of context.
- CONCERN: <what> — the reply is wrong or misleading; it should be revised.
- BLOCKER: <what> — sending it would be harmful or false.
Do not rewrite the reply. One line only.`;

type Complete = (model: Model<any>, context: Context, signal?: AbortSignal) => Promise<AssistantMessage>;

/** Judges a run's reply with the reflect role's model. */
export class RoleReflector implements Reflector {
  static readonly SYSTEM_PROMPT = SYSTEM_PROMPT;

  constructor(
    private readonly runtime: ModelRuntime,
    private readonly ref: ModelRef | (() => ModelRef | undefined),
    private readonly complete: Complete = (m, c, signal) => runtime.completeSimple(m, c, { signal }),
    private readonly timeoutMs: number | (() => number) = 20_000,
    private readonly log: Logger = defaultLog,
    private readonly onUsage?: UsageSink,
  ) {}

  async review(view: RunView, signal?: AbortSignal, o?: { sessionId?: string; runId?: string }): Promise<Verdict> {
    if (signal?.aborted) return { kind: "ok" };
    const ref = typeof this.ref === "function" ? this.ref() : this.ref;
    if (!ref) return { kind: "ok" };
    const timeoutMs = typeof this.timeoutMs === "function" ? this.timeoutMs() : this.timeoutMs;
    const timeout = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = Promise.withResolvers<never>();
    const onStop = () => stopped.reject(new Error("reflect aborted"));
    signal?.addEventListener("abort", onStop, { once: true });
    try {
      const model = findModel(this.runtime, ref);
      const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      const timedOut = Promise.withResolvers<never>();
      timer = setTimeout(() => {
        timedOut.reject(new Error(`no answer within ${timeoutMs} ms`));
        timeout.abort();
      }, timeoutMs);
      const call = this.complete(
        model,
        { systemPrompt: SYSTEM_PROMPT, messages: [{ role: "user", content: [{ type: "text", text: viewPrompt(view) }], timestamp: Date.now() }] },
        combined,
      );
      call.catch(() => {});
      const msg = await Promise.race([call, timedOut.promise, stopped.promise]);
      if (msg.usage) {
        this.onUsage?.({
          provider: msg.provider ?? model.provider,
          model: msg.model ?? model.id,
          source: "reflect",
          role: "reflect",
          sessionId: o?.sessionId ?? null,
          runId: o?.runId ?? null,
          usage: msg.usage,
          modelPricing: model,
        });
      }
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        throw new Error(msg.errorMessage ?? `reflect model ${msg.stopReason}`);
      }
      const text = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
      return parseVerdict(text);
    } catch (e) {
      if (signal?.aborted) return { kind: "ok" };
      // A broken reviewer must not cost the user their reply.
      this.log.warn(`reflect could not finish, posting the reply as written: ${e instanceof Error ? e.message : String(e)}`, "reflect");
      return { kind: "ok" };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onStop);
    }
  }
}
