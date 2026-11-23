/** The install tools and commands, bound per caller: each asks, takes secrets and vets where its caller is. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ApprovalControl } from "../approval/service.ts";
import type { Command, CommandContext } from "../gateway/commands.ts";
import type { Outgoing } from "../gateway/platform.ts";
import type { OpenRequest, Router } from "../gateway/router.ts";
import { installCommands, installTools, type InstallContext } from "./tools.ts";

export interface InstallWiringOptions {
  agentDir: string;
  dataDir: string;
  configDir: string;
  trustedMcp: readonly string[];
  approvals: Pick<ApprovalControl, "confirm">;
  /** Read at use: the Router is built with these tools, so it does not exist yet when they are made. */
  router(): Router;
}

export interface InstallWiring {
  /** A session's install tools: its prompts go through its own sink and key, and it vets under itself. */
  toolsFor(r: OpenRequest): ToolDefinition[];
  /** The /skill and /mcp commands: their prompts go to the place the command came from. */
  commands(): Command[];
}

export function installWiring(o: InstallWiringOptions): InstallWiring {
  const context = (out: Outgoing, key: string, vet: InstallContext["vet"], runless = false): InstallContext => ({
    agentDir: o.agentDir, dataDir: o.dataDir, configDir: o.configDir, trustedMcp: o.trustedMcp,
    vet,
    ask: (prompt, signal) =>
      o.approvals.confirm(key, out, { tool: "install", detail: prompt, reasons: ["installs a skill or server"] }, { ...(signal ? { signal } : {}), ...(runless ? { runless } : {}) }),
    secret: (name) => out.secret?.(name) ?? Promise.resolve(undefined),
  });
  const forSession = (r: OpenRequest) =>
    context(r.sink, r.approvalKey, (task, stagingDir) => o.router().runSubagent(o.router().sessionState(r.sessionId), task, "default", { vetting: { stagingDir } }));
  const forCommand = (c: CommandContext) =>
    context(c.out, o.router().placeApprovalKey(c.place), (task, stagingDir) => o.router().runSubagentAt(c.place, c.out, task, "default", { vetting: { stagingDir } }), true);
  return {
    toolsFor: (r) => installTools(forSession(r)),
    commands: () => installCommands({
      runTool: async (c, name, args) => {
        const tool = installTools(forCommand(c)).find((t) => t.name === name);
        if (!tool) return `No tool ${name}.`;
        const r = await tool.execute("cmd", args, undefined, undefined, undefined as never);
        return r.content.map((p) => ("text" in p ? p.text : "")).join("");
      },
    }),
  };
}
