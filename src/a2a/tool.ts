/** `a2a_send(agent, message, contextId?)`: talk to a configured remote A2A agent. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { A2aAgentConfig } from "../config/load.ts";
import type { CheckResult } from "../approval/service.ts";
import type { ToolCall } from "../approval/call.ts";
import { A2aClient, type A2aSendResult } from "./client.ts";

const params = Type.Object({
  agent: Type.String({ description: "The configured A2A agent's name" }),
  message: Type.String({ description: "The text to send" }),
  contextId: Type.Optional(Type.String({ description: "Continue an earlier conversation by its contextId" })),
});

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

export interface A2aToolContext {
  agents(): { name: string; url: string }[];
  send(agent: string, message: string, contextId: string | undefined, signal?: AbortSignal): Promise<A2aSendResult>;
}

export function a2aSendTool(ctx: A2aToolContext): ToolDefinition<typeof params> {
  // Follow-ups continue the remote conversation even when the model omits contextId.
  const lastContext = new Map<string, string>();
  return {
    name: "a2a_send",
    label: "Send to an A2A agent",
    description:
      "Send a message to a configured A2A agent and return its reply (text and artifacts). " +
      `Agents: ${ctx.agents().map((a) => `${a.name} (${a.url})`).join(", ")}. ` +
      "A follow-up without contextId continues the previous conversation with that agent.",
    parameters: params,
    async execute(_id, args, signal) {
      try {
        const contextId = args.contextId ?? lastContext.get(args.agent);
        const reply = await ctx.send(args.agent, args.message, contextId, signal);
        if (reply.contextId) lastContext.set(args.agent, reply.contextId);
        const header = `[a2a ${args.agent}${reply.state ? ` ${reply.state}` : ""}]`;
        return result(`${header}\n${reply.text}`.trim(), reply.failed);
      } catch (e) {
        if (signal?.aborted) return result("Stopped.", true);
        return result(e instanceof Error ? e.message : String(e), true);
      }
    },
  };
}

/** The tools a main session gets: one client per configured agent, so its Agent Card is fetched once. */
export function a2aToolsFor(
  agents: Record<string, A2aAgentConfig>,
  check: (call: ToolCall, o?: { signal?: AbortSignal }) => Promise<CheckResult>,
): ToolDefinition[] {
  const names = Object.keys(agents);
  if (names.length === 0) return [];
  const clients = new Map(names.map((name) => [name, new A2aClient({ name, config: agents[name]!, check })]));
  return [a2aSendTool({
    agents: () => names.map((name) => ({ name, url: agents[name]!.url })),
    send: (name, message, contextId, signal) => {
      const client = clients.get(name);
      if (!client) throw new Error(`No A2A agent "${name}". Configured: ${names.join(", ")}.`);
      return client.send(message, contextId, signal);
    },
  })];
}
