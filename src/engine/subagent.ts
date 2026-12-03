import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const params = Type.Object({
  task: Type.String({ description: "The self-contained task to run; its final reply is this tool's result" }),
  role: Type.Optional(Type.String({ description: "A configured role to run it on (default smol)" })),
  background: Type.Optional(Type.Boolean({ description: "Run in the background and return the subagent id immediately (default false)" })),
  cwd: Type.Optional(Type.String({ description: "Working directory for an acp: subagent (relative resolves against the workspace); ignored/rejected for other roles" })),
});

const sendParams = Type.Object({
  id: Type.String({ description: "The subagent's short id" }),
  message: Type.String({ description: "The follow-up instructions or answer to send to the subagent" }),
  background: Type.Optional(Type.Boolean({ description: "When continuing an idle subagent, run in the background instead of waiting (default false)" })),
});

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

/** What the Router gives the tool: it runs the task and names the roles the call may choose. */
export interface SubagentContext {
  /** Runs the task in a subagent session on the named role; resolves to the reply text or background confirmation. */
  run(task: string, role: string, background?: boolean, cwd?: string): Promise<string>;
  /** The roles a call may name, with the model each resolves to, for the description. */
  roleChoices(): { name: string; model: string }[];
}

export interface SubagentSendContext {
  /** Sends a follow-up message or steer to a live (running or idle) subagent of this session. */
  send(id: string, message: string, background?: boolean): Promise<string>;
}

/**
 * `subagent(task, role?, background?)`: self-contained work in a session of its own. Its approvals follow the parent's,
 * its limits are its own, and it stays resumable while the parent session stays live. A subagent never gets this tool itself.
 */
export function subagentTool(ctx: SubagentContext): ToolDefinition<typeof params> {
  return {
    name: "subagent",
    label: "Run a subagent",
    description:
      `Run a self-contained task in a session of its own and return its final reply (or start it in the background with background: true). ` +
      `Roles: ${ctx.roleChoices().map((r) => `${r.name} (${r.model})`).join(", ")}. Default smol. ` +
      `cwd is supported only for acp: roles.`,
    parameters: params,
    async execute(_id, args, signal, _onUpdate, _ctx) {
      try {
        const role = args.role ?? "smol";
        if (args.cwd !== undefined && !role.startsWith("acp:")) {
          return result("cwd is only supported for acp: subagents.", true);
        }
        return result(await ctx.run(args.task, role, args.background, args.cwd));
      } catch (e) {
        // The parent sees why the subagent failed; an abort reads as a stop, not an error.
        if (signal?.aborted) return result("Stopped.", true);
        return result((e as Error).message, true);
      }
    },
  };
}

/**
 * `subagent_send(id, message, background?)`: steers a running background subagent or continues a finished/idle one
 * with its full context.
 */
export function subagentSendTool(ctx: SubagentSendContext): ToolDefinition<typeof sendParams> {
  return {
    name: "subagent_send",
    label: "Send to a subagent",
    description:
      "Send a message to a live subagent of this session by its short id: steers a running background subagent immediately, or continues an idle subagent with its full context.",
    parameters: sendParams,
    async execute(_id, args, signal, _onUpdate, _ctx) {
      try {
        return result(await ctx.send(args.id, args.message, args.background));
      } catch (e) {
        if (signal?.aborted) return result("Stopped.", true);
        return result((e as Error).message, true);
      }
    },
  };
}
