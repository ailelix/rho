import type { Model } from "@earendil-works/pi-ai";
import type { CompactionResult, ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { compact, estimateTokens } from "@earendil-works/pi-coding-agent";
import { findModel } from "../models/runtime.ts";
import type { ModelRef } from "../models/ref.ts";
import { log } from "../log.ts";
import { clockSection } from "./prompt.ts";
import type { Snapshots } from "../memory/snapshot.ts";
import type { PlanStep } from "../store/db.ts";
import type { ToolCall } from "../approval/call.ts";
import { denialMessage, type CheckResult } from "../approval/service.ts";

/** Adds today's date, in the owner's zone, to the system prompt on every run. */
export function clockExtension(timeZone: string): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.clock = clockSection(new Date(), timeZone);
    });
  };
}

/**
 * Adds the session's plan to the system prompt on every run. pi rebuilds the prompt per run, so the plan
 * rides compactions and restarts by itself: the section is read from the store at each build.
 */
export function planExtension(plan: () => PlanStep[] | undefined): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      const steps = plan();
      if (!steps?.length) return;
      event.systemPromptOptions.sections.plan = `The current plan for this work:\n${steps
        .map((s) => `- [${s.status === "in_progress" ? "~" : s.status === "done" ? "x" : " "}] ${s.text}`)
        .join("\n")}\nKeep it current with update_plan.`;
    });
  };
}

export interface GoalPromptInfo {
  text: string;
  round: number;
  maxRounds: number;
}

/**
 * Adds the session's active goal to the system prompt on every run. Because pi rebuilds the prompt
 * from extensions per run, the goal rides compactions and restarts untouched.
 */
export function goalExtension(goal: () => GoalPromptInfo | undefined): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      const g = goal();
      if (!g) return;
      const limit = g.maxRounds > 0 ? `/${g.maxRounds}` : "";
      event.systemPromptOptions.sections.goal = `Pinned goal (round ${g.round}${limit}): ${g.text}\nKeep working toward this goal across runs until it is genuinely reached or blocked.`;
    });
  };
}

/** Tells the model where rho loads skills from so new skills go into `<agentDir>/skills`. */
export function skillsDirExtension(agentDir: string): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.skilldir = `Your skills are in ${join(agentDir, "skills", "<name>", "SKILL.md")}; a skill you write goes there.`;
    });
  };
}

/** Tells the model that rho owns MCP servers' connections and secrets, so it calls their tools instead of digging through config. */
export function mcpHintExtension(configured: () => boolean): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      if (!configured()) return;
      event.systemPromptOptions.sections.mcphint =
        "rho connects the MCP servers and supplies their secrets: call their tools directly (through tool_search for deferred ones) and don't inspect .env, mcp.json or process environments to use or debug them.";
    });
  };
}

/** Marks the session as a subagent's: its final message is its report, not a reply to the owner. */
export function subagentExtension(): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.subagent = "You are running as a subagent inside rho. Your final message is your report to the parent agent; it is not shown to the user.";
    });
  };
}

/** Forces the parent session's rendered system prompt onto a throwaway `/btw` session. */
export function btwPromptExtension(systemPrompt: string): ExtensionFactory {
  return (pi) => {
    if (!systemPrompt) return;
    pi.on("before_agent_start", () => ({ systemPrompt }));
  };
}

export interface LiveSubagentInfo { short: string; running: boolean; task: string }

/** Lists this parent session's live (running or idle/resumable) subagents on demand so compaction never loses their ids. */
export function liveSubagentsExtension(list: () => LiveSubagentInfo[]): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      const items = list();
      if (items.length === 0) return;
      event.systemPromptOptions.sections.subagents =
        "Active or resumable subagents in this session (address with subagent_send):\n"
        + items.map((x) => `- ${x.short} [${x.running ? "running" : "idle"}]: ${x.task}`).join("\n");
    });
  };
}

/** Adds SOUL.md as the `soul` section when this session loaded one; pi wraps it in `<soul>` tags. */
export function soulExtension(section: () => string | undefined): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      const text = section();
      if (text) event.systemPromptOptions.sections.soul = text;
    });
  };
}

/**
 * Adds the session's memory snapshot to the system prompt on every run, and the nudge when it is due.
 * pi rebuilds the prompt per run, so a refresh() shows up on the next run of the same session.
 */
export function memoryExtension(snap: Snapshots, o: { nudge?: () => string | undefined } = {}): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.memory = snap.section();
      const nudge = o.nudge?.();
      if (nudge) event.systemPromptOptions.sections.nudge = nudge;
    });
  };
}

type Preparation = Parameters<typeof compact>[0];
type Message = Preparation["messagesToSummarize"][number];

/** A summary request carries the conversation as text; it is kept to this share of the summarizing model's window. */
const SUMMARY_INPUT_SHARE = 0.5;
/** Of that share, what the running summary of the earlier chunks may take up. */
const RUNNING_SUMMARY_SHARE = 0.2;

const tokensOf = (msgs: readonly Message[], estimate: (m: Message) => number) => msgs.reduce((n, m) => n + estimate(m), 0);

/** Splits `msgs` into consecutive runs of at most `budget` tokens; a message larger than that is a run of its own. */
function chunkMessages(msgs: readonly Message[], budget: number, estimate: (m: Message) => number): Message[][] {
  const chunks: Message[][] = [];
  let cur: Message[] = [];
  let size = 0;
  for (const m of msgs) {
    const t = estimate(m);
    if (cur.length > 0 && size + t > budget) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(m);
    size += t;
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

/**
 * Splits a compaction whose history does not fit one summary request of `budget` tokens into several, each
 * summarizing the next chunk on top of the summary so far; undefined when one request fits. This happens when a
 * session moves to a model with a smaller window (500k of context, a 262k model) or the compact model's window is
 * small. A split turn's prefix too big for one request gives its earlier messages to the history chunks.
 * The last part keeps the original turn prefix (or its tail), file operations and first kept entry.
 */
export function compactionParts(prep: Preparation, budget: number, estimate: (m: Message) => number = estimateTokens): Preparation[] | undefined {
  if (!(budget > 0)) return undefined;
  const historyBudget = Math.max(1, Math.floor(budget * (1 - RUNNING_SUMMARY_SHARE)));
  const prefix = prep.isSplitTurn ? prep.turnPrefixMessages : [];
  const historyFits = tokensOf(prep.messagesToSummarize, estimate) <= historyBudget;
  if (historyFits && tokensOf(prefix, estimate) <= budget) return undefined;

  // Keep the prefix's newest messages that fit; the older ones join the history.
  let keep = prefix.length;
  let size = 0;
  while (keep > 0) {
    const t = estimate(prefix[keep - 1]!);
    if (keep < prefix.length && size + t > budget) break; // the newest message stays, whatever its size
    size += t;
    keep--;
  }
  const tail = prefix.slice(keep);
  const history = [...prep.messagesToSummarize, ...prefix.slice(0, keep)];
  const chunks = chunkMessages(history, historyBudget, estimate);
  if (chunks.length === 0) chunks.push([]);
  const empty = { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() } as Preparation["fileOps"];
  return chunks.map((chunk, i) =>
    i < chunks.length - 1
      ? { ...prep, messagesToSummarize: chunk, turnPrefixMessages: [], isSplitTurn: false, fileOps: empty }
      : { ...prep, messagesToSummarize: chunk, turnPrefixMessages: tail, isSplitTurn: tail.length > 0 },
  );
}

/**
 * Summarizes with the `compact` role's model instead of the session's own, in several requests when the history is
 * larger than that model's window allows (see compactionParts). Any failure falls back to pi's default compaction.
 */
export function compactRoleExtension(
  runtime: ModelRuntime,
  ref: ModelRef,
  compactFn: typeof compact = compact,
  onCompact?: (model: Model<any>, result: CompactionResult) => void,
): ExtensionFactory {
  return (pi) => {
    pi.on("session_before_compact", async (event, ctx) => {
      try {
        const model = findModel(runtime, ref);
        const parts = compactionParts(event.preparation, Math.floor((model.contextWindow ?? 0) * SUMMARY_INPUT_SHARE));
        // pi's own compaction already uses the session's model; it is only replaced when the history must be split.
        if (!parts && ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id) return;
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        if (!auth.ok) return;
        const headers = Object.fromEntries(Object.entries(auth.headers ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
        let summary = event.preparation.previousSummary;
        let compaction: CompactionResult | undefined;
        for (const part of parts ?? [event.preparation]) {
          compaction = await compactFn({ ...part, previousSummary: summary }, model, auth.apiKey, headers, event.customInstructions, event.signal);
          onCompact?.(model, compaction);
          summary = compaction.summary;
        }
        if (parts) log.info(`compacted ${event.preparation.tokensBefore} tokens in ${parts.length} summary requests to fit ${ref.provider}/${ref.model}`, "compact");
        return { compaction: compaction! };
      } catch (e) {
        if (!event.signal.aborted) log.error(`compaction with ${ref.provider}/${ref.model} failed, using default: ${(e as Error).message}`, "compact");
        return;
      }
    });
  };
}

export interface ApprovalHook {
  check(call: ToolCall, o: { sessionFile?: string; signal?: AbortSignal }): Promise<CheckResult>;
  /** Fills an undo record's after-hash when the tool finished, or drops it when the tool failed. */
  after?(undoId: string, succeeded: boolean): void;
}

/** Sends every tool call, nested codemode calls included, through the approval hook. Any error blocks the call. */
export function approvalExtension(hook: ApprovalHook): ExtensionFactory {
  return (pi) => {
    // The call's id is what pairs an allowed write with its result, so the undo record can be completed.
    const undos = new Map<string, string>();
    pi.on("tool_call", async (event, ctx) => {
      try {
        const info = pi.getAllTools().find((t) => t.name === event.toolName);
        const call: ToolCall = { tool: event.toolName, input: event.input, annotations: info?.annotations, namespace: info?.namespace?.name };
        const result = await hook.check(call, { sessionFile: ctx.sessionManager.getSessionFile(), signal: ctx.signal });
        if (result.allow) {
          if (result.undoId !== undefined) undos.set(event.toolCallId, result.undoId);
          return undefined;
        }
        if (result.endRun) ctx.abort();
        return { block: true, reason: result.message ?? denialMessage(result.why) };
      } catch (e) {
        return { block: true, reason: denialMessage(`approval failed: ${(e as Error).message}`) };
      }
    });
    pi.on("tool_result", (event) => {
      const id = undos.get(event.toolCallId);
      if (id === undefined) return;
      undos.delete(event.toolCallId);
      try {
        hook.after?.(id, !event.isError);
      } catch {
        // Bookkeeping only: a record that cannot be completed stays without an after-hash, and /undo refuses it.
      }
    });
  };
}
