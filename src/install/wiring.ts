/** The install tools and commands, bound per caller: each asks, takes secrets and vets where its caller is. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ApprovalControl } from "../approval/service.ts";
import type { Command, CommandContext } from "../gateway/commands.ts";
import type { Outgoing } from "../gateway/platform.ts";
import type { OpenRequest, Router } from "../gateway/router.ts";
import { installCommands, installTools, type InstallContext } from "./tools.ts";
import { withTrustedMcp } from "../setup/write.ts";
import { visible } from "../utils/visible.ts";
import { chmodSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, unlinkSync } from "node:fs";

export interface InstallWiringOptions {
  agentDir: string;
  dataDir: string;
  configDir: string;
  /** `cfg.paths.configFile`: the file `[approval] trusted_mcp` is rewritten in (a RHO_CONFIG name too). */
  configFile: string;
  /** Read at use: the list rho rewrites and the live approvals see. */
  trustedMcp: readonly string[];
  /** Sets the trusted list the running Approvals uses, without a restart. */
  setTrustedMcp(names: string[]): void;
  approvals: Pick<ApprovalControl, "confirm" | "attended">;
  /** Env names reserved by rho, `.env` or runtime; colliding secret names are refused before fetching. */
  reservedEnv?: () => readonly string[];
  /** Read at use: the Router is built with these tools, so it does not exist yet when they are made. */
  router(): Router;
}

export interface InstallWiring {
  /** A session's install tools: its prompts go through its own sink and key, and it vets under itself. */
  toolsFor(r: OpenRequest): ToolDefinition[];
  /** The /skill and /mcp commands: their prompts go to the place the command came from. */
  commands(): Command[];
}

/** Rewrites trusted_mcp in the config (through any symlink target) and updates the live list; a missing file is created minimal. */
function rewriteTrust(o: InstallWiringOptions, name: string, add: boolean): void {
  if (!add && !o.trustedMcp.includes(name)) return;
  let file = o.configFile;
  try {
    file = realpathSync(o.configFile);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  let text = "";
  let mode: number | undefined;
  try {
    text = readFileSync(file, "utf8");
    mode = statSync(file).mode & 0o777;
  } catch { /* none yet: withTrustedMcp creates the [approval] table */ }
  const names = new Set(o.trustedMcp);
  if (add) names.add(name);
  else names.delete(name);
  const list = [...names];
  // Through a temporary and a rename beside the real file: a crash mid-write never leaves a config rho cannot start with, and a symlink stays a symlink.
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, withTrustedMcp(text, list), mode !== undefined ? { mode } : {});
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  o.setTrustedMcp(list);
}

export function installWiring(o: InstallWiringOptions): InstallWiring {
  const context = (out: Outgoing, key: string, vet: InstallContext["vet"], runless = false): InstallContext => ({
    agentDir: o.agentDir, dataDir: o.dataDir, configDir: o.configDir, trustedMcp: o.trustedMcp,
    vet,
    ask: (prompt, signal, action = "install", fullDetail) =>
      o.approvals.confirm(
        key, out,
        { tool: "install", detail: prompt, ...(fullDetail !== undefined ? { fullDetail } : {}), reasons: [action === "remove" ? "removes a skill or server" : "installs a skill or server"] },
        { ...(signal ? { signal } : {}), ...(runless ? { runless } : {}) },
      ),
    secret: (name) => out.secret?.(name) ?? Promise.resolve(undefined),
    askTrust: (name, signal) =>
      o.approvals.confirm(
        key, out,
        { tool: "install", detail: `Trust MCP server "${visible(name)}"? Its tools would run without asking.`, reasons: ["trusts an MCP server"] },
        { ...(signal ? { signal } : {}), ...(runless ? { runless } : {}) },
      ),
    trust: (name) => rewriteTrust(o, name, true),
    untrust: (name) => rewriteTrust(o, name, false),
    ...(o.reservedEnv ? { reservedEnv: o.reservedEnv } : {}),
    attended: () => (runless ? true : (o.approvals.attended?.(key) ?? true)),
  });
  const forSession = (r: OpenRequest) =>
    context(r.sink, r.approvalKey, (task, stagingDir) => o.router().runSubagent(o.router().sessionState(r.sessionId), task, "default", { vetting: { stagingDir } }));
  const forCommand = (c: CommandContext) =>
    context(c.out, o.router().placeApprovalKey(c.place), (task, stagingDir) => o.router().runSubagentAt(c.place, c.out, task, "default", { vetting: { stagingDir }, ...(c.signal ? { signal: c.signal } : {}) }), true);
  return {
    toolsFor: (r) => installTools(forSession(r)),
    commands: () => installCommands({
      runTool: async (c, name, args) => {
        const tool = installTools(forCommand(c)).find((t) => t.name === name);
        if (!tool) return `No tool ${name}.`;
        const r = await tool.execute("cmd", args, c.signal, undefined, undefined as never);
        return r.content.map((p) => ("text" in p ? p.text : "")).join("");
      },
    }),
  };
}
