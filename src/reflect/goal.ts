/**
 * The goal judge: decides after each `/goal` round whether the goal is reached, still has concrete work left,
 * or is blocked waiting on the owner. Uses `roles.reflect` when configured, falling back to the session's model.
 */
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { log as defaultLog, type Logger } from "../log.ts";
import type { ModelRef } from "../models/ref.ts";
import { findModel } from "../models/runtime.ts";
import type { UsageSink } from "../store/usage.ts";
import { viewPrompt, type RunView } from "./view.ts";

export type GoalVerdict =
  | { kind: "done" }
  | { kind: "continue"; left: string }
  | { kind: "blocked"; need: string };

export interface GoalJudgeInput {
  goal: { text: string; round: number; maxRounds: number; elapsedMs: number; maxHours: number };
  view: RunView;
  fallbackRef: ModelRef;
  sessionId?: string;
  /** Activity's run, so this judgement's tokens join its run record. */
  runId?: string;
}

export interface GoalJudge {
  judge(input: GoalJudgeInput, signal?: AbortSignal): Promise<GoalVerdict>;
}

const NOTE_MAX = 400;

const GOAL_SYSTEM_PROMPT = `You judge whether an agent working across multiple runs has reached the user's goal.
Inspect the goal, the tool calls that ran this round, and the agent's latest reply.
Verify claims against actual tool calls and results — do not trust an unverified claim of success.
Answer with one line only:
- DONE — the goal is genuinely complete and verified.
- CONTINUE <what's left> — concrete next work remains that the agent can do on its own.
- BLOCKED <what's needed> — progress cannot continue without owner input, credentials, a decision, or an external condition.`;

function cleanNote(raw: string): string {
  return raw.replace(/^[\s:—–-]+/, "").replace(/\s+/g, " ").trim().slice(0, NOTE_MAX);
}

/** Parses `DONE`, `CONTINUE <left>`, or `BLOCKED <need>`. Unrecognized output pauses safely as BLOCKED. */
export function parseGoalVerdict(text: string): GoalVerdict {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("```"));

  for (let i = 0; i < lines.length; i++) {
    const cleaned = lines[i]!.replace(/^[\s*`#>-]+/, "").trim();
    const m = /^([A-Za-z]+)\b/.exec(cleaned);
    if (!m) continue;
    const word = m[1]?.toUpperCase();
    if (!word) continue;
    const sameLine = cleaned.slice(m[0].length);
    const trailing = lines.slice(i + 1).join(" ");
    const combinedNote = cleanNote([sameLine, trailing].filter(Boolean).join(" "));
    switch (word) {
      case "DONE":
        return { kind: "done" };
      case "CONTINUE":
        return { kind: "continue", left: combinedNote || "continue working toward the goal" };
      case "BLOCKED":
        return { kind: "blocked", need: combinedNote || "owner input or external action needed" };
    }
  }

  return { kind: "blocked", need: "goal judge returned an unrecognized verdict" };
}

/** Formats a parsed verdict into a short persisted status string. */
export function formatGoalVerdict(v: GoalVerdict): string {
  switch (v.kind) {
    case "done":
      return "DONE";
    case "continue":
      return `CONTINUE ${v.left}`;
    case "blocked":
      return `BLOCKED ${v.need}`;
  }
}

/** Builds the user prompt sent to the goal judge from the goal metadata and this round's RunView. */
export function goalJudgePrompt(goal: GoalJudgeInput["goal"], view: RunView): string {
  const maxR = goal.maxRounds > 0 ? String(goal.maxRounds) : "unlimited";
  const maxH = goal.maxHours > 0 ? `${goal.maxHours}h` : "unlimited";
  const elapsedMin = Math.round(Math.max(0, goal.elapsedMs) / 60_000);
  return [
    `Goal: ${goal.text}`,
    `Progress: round ${goal.round}/${maxR}, elapsed ${elapsedMin}m (budget ${maxH})`,
    "",
    viewPrompt(view),
  ].join("\n");
}

type Complete = (model: Model<any>, context: Context, signal?: AbortSignal) => Promise<AssistantMessage>;

/** Judges one `/goal` round using `roles.reflect`, or `fallbackRef` when `roles.reflect` is not configured. */
export class RoleGoalJudge implements GoalJudge {
  static readonly SYSTEM_PROMPT = GOAL_SYSTEM_PROMPT;

  constructor(
    private readonly runtime: ModelRuntime,
    private readonly ref: ModelRef | undefined | (() => ModelRef | undefined),
    private readonly complete: Complete = (m, c, signal) => runtime.completeSimple(m, c, { signal }),
    private readonly timeoutMs: number | (() => number) = 20_000,
    private readonly log: Logger = defaultLog,
    private readonly onUsage?: UsageSink,
  ) {}

  async judge(input: GoalJudgeInput, signal?: AbortSignal): Promise<GoalVerdict> {
    if (signal?.aborted) return { kind: "blocked", need: "goal stopped" };
    const timeoutMs = typeof this.timeoutMs === "function" ? this.timeoutMs() : this.timeoutMs;
    const timeout = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stopped = Promise.withResolvers<never>();
    const onStop = () => stopped.reject(new Error("goal judge aborted"));
    signal?.addEventListener("abort", onStop, { once: true });
    try {
      const configuredRef = typeof this.ref === "function" ? this.ref() : this.ref;
      const ref = configuredRef ?? input.fallbackRef;
      const role = configuredRef ? "reflect" : "default";
      const model = findModel(this.runtime, ref);
      const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
      const timedOut = Promise.withResolvers<never>();
      timer = setTimeout(() => {
        timedOut.reject(new Error(`no answer within ${timeoutMs} ms`));
        timeout.abort();
      }, timeoutMs);
      const call = this.complete(
        model,
        {
          systemPrompt: GOAL_SYSTEM_PROMPT,
          messages: [{ role: "user", content: [{ type: "text", text: goalJudgePrompt(input.goal, input.view) }], timestamp: Date.now() }],
        },
        combined,
      );
      call.catch(() => {});
      const msg = await Promise.race([call, timedOut.promise, stopped.promise]);
      if (msg.usage) {
        this.onUsage?.({
          provider: msg.provider ?? model.provider,
          model: msg.model ?? model.id,
          source: "reflect",
          role,
          sessionId: input.sessionId ?? null,
          runId: input.runId ?? null,
          usage: msg.usage,
          modelPricing: model,
        });
      }
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        throw new Error(msg.errorMessage ?? `goal judge model ${msg.stopReason}`);
      }
      const text = msg.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
      return parseGoalVerdict(text);
    } catch (e) {
      if (signal?.aborted) return { kind: "blocked", need: "goal stopped" };
      const msg = e instanceof Error ? e.message : String(e);
      this.log.warn(`goal judge failed, pausing goal: ${msg}`, "goal");
      return { kind: "blocked", need: `goal judge failed: ${msg}` };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onStop);
    }
  }
}
