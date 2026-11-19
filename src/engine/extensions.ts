import type { ExtensionFactory, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { compact } from "@earendil-works/pi-coding-agent";
import { findModel } from "../models/runtime.ts";
import type { ModelRef } from "../models/ref.ts";
import { clockSection } from "./prompt.ts";

/** Adds today's date, in the owner's zone, to the system prompt on every run. */
export function clockExtension(timeZone: string): ExtensionFactory {
  return (pi) => {
    pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections.clock = clockSection(new Date(), timeZone);
    });
  };
}

/** Summarizes with the `compact` role's model instead of the session's own. */
export function compactRoleExtension(runtime: ModelRuntime, ref: ModelRef): ExtensionFactory {
  return (pi) => {
    pi.on("session_before_compact", async (event, ctx) => {
      const model = findModel(runtime, ref);
      if (ctx.model && ctx.model.provider === model.provider && ctx.model.id === model.id) return;
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) return;
      const headers = Object.fromEntries(Object.entries(auth.headers ?? {}).filter((e): e is [string, string] => typeof e[1] === "string"));
      const compaction = await compact(event.preparation, model, auth.apiKey, headers, event.customInstructions, event.signal);
      return { compaction };
    });
  };
}
