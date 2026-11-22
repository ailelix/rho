import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const params = Type.Object({
  task: Type.String({ description: "The self-contained task to run; its final reply is this tool's result" }),
  role: Type.Optional(Type.String({ description: "A configured role to run it on (default smol)" })),
});

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

/** What the Router gives the tool: it runs the task and names the roles the call may choose. */
export interface SubagentContext {
  /** Runs the task in a fresh in-memory session on the named role; resolves to the reply text. */
  run(task: string, role: string): Promise<string>;
  /** The roles a call may name, with the model each resolves to, for the description. */
  roleChoices(): { name: string; model: string }[];
}

/**
 * `subagent(task, role?)`: self-contained work in a session of its own. Its approvals follow the parent's,
 * its limits are its own, and its final message is its report. A subagent never gets this tool itself.
 */
export function subagentTool(ctx: SubagentContext): ToolDefinition<typeof params> {
  return {
    name: "subagent",
    label: "Run a subagent",
    description:
      `Run a self-contained task in a session of its own and return its final reply. ` +
      `Roles: ${ctx.roleChoices().map((r) => `${r.name} (${r.model})`).join(", ")}. Default smol.`,
    parameters: params,
    async execute(_id, args, signal, _onUpdate, _ctx) {
      try {
        return result(await ctx.run(args.task, args.role ?? "smol"));
      } catch (e) {
        // The parent sees why the subagent failed; an abort reads as a stop, not an error.
        if (signal?.aborted) return result("Stopped.", true);
        return result((e as Error).message, true);
      }
    },
  };
}
