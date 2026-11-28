import type { Model } from "@earendil-works/pi-ai";
import type { CompactionResult, ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { compact } from "@earendil-works/pi-coding-agent";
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
        "rho connects the MCP servers and supplies their secrets: call their tools directly (through tool_search for deferred ones) and don't inspect .env, mcp.json or process environments to use or debug them; /mcp list shows their state.";
    });
  };
}

/** Marks the session as a subagent's: its final message is its report, not a reply to the owner. */
export function subagentExtension(): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.subagent = "You are running as a subagent inside rho. Your final message is your report to the parent agent; it is not shown to the owner.";
    });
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

/** Summarizes with the `compact` role's model instead of the session's own. Any failure falls back to pi's default compaction. */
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
        if (ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id) return;
        const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
        if (!auth.ok) return;
        const headers = Object.fromEntries(Object.entries(auth.headers ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
        const compaction = await compactFn(event.preparation, model, auth.apiKey, headers, event.customInstructions, event.signal);
        onCompact?.(model, compaction);
        return { compaction };
      } catch (e) {
        if (!event.signal.aborted) log.error(`compaction with ${ref.provider}/${ref.model} failed, using default: ${(e as Error).message}`, "compact");
        return;
      }
    });
  };
}

export interface ApprovalHook {
  check(call: ToolCall, o: { sessionFile?: string; signal?: AbortSignal }): Promise<CheckResult>;
}

/** Sends every tool call, nested codemode calls included, through the approval hook. Any error blocks the call. */
export function approvalExtension(hook: ApprovalHook): ExtensionFactory {
  return (pi) => {
    pi.on("tool_call", async (event, ctx) => {
      try {
        const info = pi.getAllTools().find((t) => t.name === event.toolName);
        const call: ToolCall = { tool: event.toolName, input: event.input, annotations: info?.annotations, namespace: info?.namespace?.name };
        const result = await hook.check(call, { sessionFile: ctx.sessionManager.getSessionFile(), signal: ctx.signal });
        if (result.allow) return undefined;
        if (result.endRun) ctx.abort();
        return { block: true, reason: denialMessage(result.why) };
      } catch (e) {
        return { block: true, reason: denialMessage(`approval failed: ${(e as Error).message}`) };
      }
    });
  };
}
