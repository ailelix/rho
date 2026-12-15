/** Wires v3 `/install`, `/skill`, `/mcp` commands and `install`, `skill_list`, `mcp_list` tools into serve/Router. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Approvals } from "../approval/service.ts";
import type { Command, CommandContext } from "../gateway/commands.ts";
import { argPreview as clipRequest } from "../gateway/progress.ts";
import type { Outgoing } from "../gateway/platform.ts";
import type { OpenRequest, Router } from "../gateway/router.ts";
import { formatMcpLines } from "../mcp/transport.ts";
import { closeMatches, loadInvocable, skillPrompt } from "../skills/invoke.ts";
import { stripControls } from "../utils/tool-format.ts";
import { removeMcp, removeSkill } from "./apply.ts";
import { installedMcp, installedSkills } from "./inventory.ts";
import { installTools, runInstall, type InstallContext } from "./tools.ts";

export interface InstallWiringOptions {
  agentDir: string;
  dataDir: string;
  configDir: string;
  /** Directories local install sources may come from. */
  localRoots?: readonly string[];
  searchTools?: ToolDefinition[];
  approvals: Approvals;
  reservedEnv?: () => string[];
  router: () => Router;
}

export interface WebInstallCallbacks {
  ask(detail: string, signal?: AbortSignal): Promise<boolean>;
  secret(name: string, signal?: AbortSignal): Promise<string | undefined>;
}

export interface InstallWiring {
  toolsFor(r: OpenRequest): ToolDefinition[];
  commands(): Command[];
  runWeb(
    request: string,
    place: import("../gateway/platform.ts").Place,
    callbacks: WebInstallCallbacks,
    signal?: AbortSignal,
  ): Promise<{ text: string; isError?: boolean; installed?: boolean }>;
}

export function installWiring(o: InstallWiringOptions): InstallWiring {
  const context = (
    out: Outgoing,
    key: string,
    runInstallSubagent: InstallContext["runInstallSubagent"],
    runless = false,
  ): InstallContext => ({
    agentDir: o.agentDir,
    dataDir: o.dataDir,
    configDir: o.configDir,
    localRoots: o.localRoots ?? [],
    searchTools: o.searchTools ?? [],
    runInstallSubagent,
    ask: (detail, signal) =>
      o.approvals.confirm(
        key,
        out,
        { tool: "install", detail, reasons: ["Continue installing?"] },
        { ...(signal ? { signal } : {}), ...(runless ? { runless } : {}) },
      ),
    ...(out.secret ? { secret: (name: string, signal?: AbortSignal) => out.secret!(name, signal) } : {}),
    canAskSecret: () => (out.canAskSecret ? out.canAskSecret() : Boolean(out.secret)),
    ...(o.reservedEnv ? { reservedEnv: o.reservedEnv } : {}),
    attended: () => (runless ? true : (o.approvals.attended?.(key) ?? true)),
  });

  const forSession = (r: OpenRequest) =>
    context(r.sink, r.approvalKey, (task, sub) =>
      o.router().runSubagent(o.router().sessionState(r.sessionId), task, "default", {
        install: { stagingDir: sub.stagingDir, stageTool: sub.stageTool, searchTools: sub.searchTools },
        ...(sub.signal ? { signal: sub.signal } : {}),
      }),
    );

  const forCommand = (c: CommandContext) =>
    context(
      c.out,
      o.router().placeApprovalKey(c.place),
      (task, sub) =>
        o.router().runSubagentAt(c.place, c.out, task, "default", {
          install: { stagingDir: sub.stagingDir, stageTool: sub.stageTool, searchTools: sub.searchTools },
          ...((sub.signal ?? c.signal) ? { signal: sub.signal ?? c.signal } : {}),
        }),
      true,
    );

  const clippedDescription = (description: string, max: number) => {
    const text = stripControls(description);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
  };
  const skillComplete = (args: string) => {
    const trimmed = args.trimStart();
    const [first = "", ...tail] = trimmed.split(/(\s+)/);
    if (tail.length > 0) {
      if (first !== "remove") return [];
      const rest = trimmed.slice(first.length).trimStart();
      return loadInvocable(o.agentDir).skills
        .map((skill) => skill.name)
        .filter((name) => name.startsWith(rest))
        .map((name) => ({ value: `remove ${name}`, label: name }));
    }
    const fixed = [
      { value: "list", label: "list — list installed skills" },
      { value: "remove", label: "remove — remove a skill" },
    ];
    const skills = loadInvocable(o.agentDir).skills.map((skill) => ({
      value: skill.name,
      label: `${skill.name} — ${clippedDescription(skill.description, 60)}`,
    }));
    return [...fixed, ...skills].filter((item) => item.value.startsWith(first));
  };

  const subComplete = (args: string, names: () => string[]) => {
    const trimmed = args.trimStart();
    if (!/\s/.test(trimmed)) {
      return ["list", "remove"]
        .filter((k) => k.startsWith(trimmed))
        .map((k) => ({ value: k, label: k }));
    }
    const [sub = "", rest = ""] = trimmed.split(/\s+/, 2);
    if (sub !== "remove") return [];
    return names()
      .filter((n) => n.startsWith(rest))
      .map((n) => ({ value: `remove ${n}`, label: n }));
  };

  return {
    toolsFor: (r) => installTools(forSession(r)),
    runWeb: async (request, place, callbacks, signal) => {
      const quietOut: Outgoing = {
        reply: async () => {},
        typing: async () => {},
        progress: async () => {},
        finishProgress: async () => {},
        ack: async () => {},
        attach: async () => {},
        approval: async () => ({ settle: async () => {} }),
      };
      const ctx: InstallContext = {
        agentDir: o.agentDir,
        dataDir: o.dataDir,
        configDir: o.configDir,
        localRoots: o.localRoots ?? [],
        searchTools: o.searchTools ?? [],
        runInstallSubagent: (task, sub) =>
          o.router().runSubagentAt(place, quietOut, task, "default", {
            install: { stagingDir: sub.stagingDir, stageTool: sub.stageTool, searchTools: sub.searchTools },
            ...((sub.signal ?? signal) ? { signal: sub.signal ?? signal } : {}),
          }),
        ask: callbacks.ask,
        secret: callbacks.secret,
        ...(o.reservedEnv ? { reservedEnv: o.reservedEnv } : {}),
        attended: () => true,
      };
      return runInstall(request, ctx, signal);
    },
    commands: () => [
      {
        name: "install",
        aliases: [],
        usage: "<request>",
        description: "Install a skill or MCP server (vetted by a subagent)",
        started: (args) => `📦 Trying to install ${clipRequest(args, 80)}…`,
        async run(c) {
          if (!c.args.trim()) return "Usage: /install <name, URL, or description>";
          const res = await runInstall(c.args, forCommand(c), c.signal);
          // Failures already start with ⚠️; only a success needs its ✅.
          return res.installed ? `✅ ${res.text}` : res.text;
        },
      },
      {
        name: "skill",
        aliases: [],
        usage: "<name> [task] | list | remove <name>",
        description: "Run, list or remove skills",
        complete: skillComplete,
        async run(c) {
          const args = c.args.trim();
          const [name = ""] = args.split(/\s+/, 1);
          if (!name || name === "list") {
            const { skills, unloadable } = loadInvocable(o.agentDir);
            const lines = skills.map((skill) => `${skill.name} — ${clippedDescription(skill.description, 80)}`);
            if (unloadable.length) lines.push(`Not loadable (no description): ${unloadable.join(", ")}`);
            return lines.length ? lines.join("\n") : "No skills installed.";
          }
          if (name === "remove") {
            const requested = args.slice(name.length).trim();
            if (!requested || /\s/.test(requested)) return "Usage: /skill <name> [task] | list | remove <name>";
            const { skills } = loadInvocable(o.agentDir);
            const loaded = skills.find((skill) => skill.name === requested);
            const directory = loaded && installedSkills(o.agentDir).find((skill) => skill.dir === loaded.baseDir)?.name;
            const res = removeSkill({ agentDir: o.agentDir, name: directory ?? requested });
            return "error" in res ? res.error : `Removed skill ${requested}.`;
          }

          const task = args.slice(name.length).trim();
          const { skills } = loadInvocable(o.agentDir);
          const skill = skills.find((candidate) => candidate.name === name);
          if (!skill) {
            const close = closeMatches(name, skills.map((candidate) => candidate.name));
            return `No skill named ${name}.${close.length ? ` Close: ${close.join(", ")}.` : ""}`;
          }
          const prompt = skillPrompt(skill, task);
          if (!prompt.ok) return prompt.error;
          await c.router.messageAs(c.place, c.out, prompt.text, task || `/skill ${name}`);
        },
      },
      {
        name: "mcp",
        aliases: [],
        usage: "list | remove <name>",
        description: "List or remove configured MCP servers",
        subcommands: [
          { name: "list", description: "List MCP servers and their connection state" },
          { name: "remove", description: "Remove an MCP server", arg: "<name>" },
        ],
        complete: (args) => subComplete(args, () => installedMcp(o.agentDir).map((s) => s.name)),
        async run(c) {
          const parts = c.args.trim().split(/\s+/).filter(Boolean);
          const [sub = "", name = ""] = parts;
          if (sub === "list" && parts.length === 1) {
            const list = installedMcp(o.agentDir);
            const snap = o.router().mcpStatusFor(c.place);
            if (!list.length && !snap?.configErrors.length) return "No MCP servers configured.";
            const byName = new Map((snap?.servers ?? []).map((s) => [s.name, s]));
            const lines = list.map((s) => {
              const target = s.command ?? s.url ?? "?";
              const st = byName.get(s.name);
              if (!st) return `${s.name} (${target})`;
              const [statusLine] = formatMcpLines({ configErrors: [], servers: [st] });
              const suffix = statusLine?.slice(s.name.length + 2) ?? st.state;
              return `${s.name} (${target}) — ${suffix}`;
            });
            for (const err of snap?.configErrors ?? []) lines.push(`config error: ${err.split("\n", 1)[0]}`);
            return lines.join("\n");
          }
          if (sub === "remove" && parts.length === 2) {
            const res = removeMcp({ agentDir: o.agentDir, name });
            return "error" in res ? res.error : `Removed MCP server ${res.name}.`;
          }
          return "Usage: /mcp list | remove <name>";
        },
      },
    ],
  };
}
