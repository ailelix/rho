/** The install tools and commands, wired through the Router's subagent and approval paths (plan 4, tasks 6-7). */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { join } from "node:path";
import { existsSync, rmSync } from "node:fs";
import type { Command, CommandContext } from "../gateway/commands.ts";
import { parseSource, type Source } from "./source.ts";
import { fetchToStaging } from "./fetch.ts";
import { reducePlugin } from "./plugin.ts";
import { pinCommand, type FetchLike } from "./pin.ts";
import { fetchPackage } from "./package.ts";
import { computeFacts, factsText, parseReport, vetPrompt } from "./vet.ts";
import { applyMcp, applySkill, installPromptText, removeMcp } from "./apply.ts";
import type { Staged } from "./fetch.ts";
import { installedMcp, installedSkills } from "./inventory.ts";

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

/** What the tools need from their host: where things live, how to vet, and how to ask the owner. */
export interface InstallContext {
  agentDir: string;
  dataDir: string;
  configDir: string;
  trustedMcp: readonly string[];
  /** Runs the vetting subagent on the staging; the Router's runSubagent on the default role. */
  vet(task: string, stagingDir: string): Promise<string>;
  /**
   * Shows the owner-only install prompt where the caller is; resolves true only on "Allow once" (a deny, a timeout or
   * a stop is false). `action` names what the owner approves, for the prompt's reason: an install (the default) or a removal.
   */
  ask(prompt: string, signal?: AbortSignal, action?: "install" | "remove"): Promise<boolean>;
  /** Asks the owner for a secret; resolves undefined when not entered (the platform's input). */
  secret(name: string): Promise<string | undefined>;
  /** Asks the trust question after an install; resolves true only on "Allow once". */
  askTrust(name: string): Promise<boolean>;
  /** Adds the server to trusted_mcp (rewriting the config) and to the live list. */
  trust(name: string): void;
  /** Drops the server from trusted_mcp and the live list. */
  untrust(name: string): void;
  /** The network, for a SKILL.md URL and a registry lookup; the default is the real one. Tests inject it. */
  fetch?: typeof fetch & FetchLike;
}

const DENIED = "Not installed: the owner did not approve.";
const SECRET_TIMEOUT = "A secret for <name> was not entered in time; nothing was written.";

/** One install's shared flow: fetch, reduce, vet, ask. Returns what the tool should reply. */
async function stageAndVet(ctx: InstallContext, source: Source, id: string, signal?: AbortSignal): Promise<
  | { ok: true; staged: Staged; report: ReturnType<typeof parseReport>; prompt: string; manifest: string }
  | { ok: false; error: string }
> {
  let staged;
  try {
    staged = await fetchToStaging({ source, dataDir: ctx.dataDir, id, ...(signal ? { signal } : {}), ...(ctx.fetch ? { fetch: ctx.fetch } : {}) });
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  // A plugin lands as one skill directory: its servers' ${CLAUDE_PLUGIN_ROOT} points there.
  staged = reducePlugin({ staged, installRoot: join(ctx.agentDir, "skills", staged.skills[0]!.name) });
  if (staged.skills.length > 1) {
    return { ok: false, error: `The source holds several skills: ${staged.skills.map((s) => s.name).join(", ")}. Give a path (#<path>) to pick one.` };
  }
  const facts = computeFacts(staged);
  const vetText = await ctx.vet(vetPrompt(staged, facts), staged.dir).catch(() => "The vetting model could not be reached.\nVERDICT: has concerns");
  const report = parseReport(vetText);
  // The manifest the prompt's facts were computed from: applySkill refuses if the staging changed since.
  const prompt = installPromptText({
    kind: "skill", name: staged.skills[0]!.name, source: sourceUrl(source),
    ...(source.kind === "git" && source.path !== undefined ? { path: source.path } : {}),
    commit: staged.commit, report, facts: factsText(facts), ...(staged.skipped.length ? { skipped: staged.skipped } : {}),
  });
  return { ok: true, staged, report, prompt, manifest: facts.manifest };
}

function sourceUrl(source: Source): string {
  return source.kind === "git" ? source.url : source.kind === "url" ? source.url : source.path;
}

/** The four owner-only tools plus the two read-tier listing tools. */
export function installTools(ctx: InstallContext): ToolDefinition[] {
  const skillInstallParams = Type.Object({ source: Type.String({ description: "The git URL, SKILL.md URL or local path to install" }) });
  const skillInstall: ToolDefinition<typeof skillInstallParams> = {
    name: "skill_install",
    label: "Install a skill",
    description: "Install a skill from a git URL (with #path), an HTTPS URL of one SKILL.md, or a local path. The owner approves each install.",
    parameters: skillInstallParams,
    async execute(_id, args, signal) {
      const source = parseSource(args.source, (p) => existsSync(p));
      if ("error" in source) return result(source.error, true);
      const id = crypto.randomUUID();
      try {
        const r = await stageAndVet(ctx, source, id, signal);
        if (!r.ok) return result(r.error, true);
        if (!(await ctx.ask(r.prompt, signal))) return result(DENIED, true);
        const applied = applySkill({ staged: r.staged, agentDir: ctx.agentDir, manifest: r.manifest });
        if ("error" in applied) return result(applied.error, true);
        // A plugin's servers are merged too (its reduction carried them); each is its own trust decision later.
        const servers = (r.staged.mcpJson as { mcpServers?: Record<string, Record<string, unknown>> } | undefined)?.mcpServers ?? {};
        const added: string[] = [];
        for (const [name, server] of Object.entries(servers)) {
          const one = applyMcp({ agentDir: ctx.agentDir, name, server });
          if ("error" in one) return result(`Installed skill ${applied.name}, but: ${one.error}`, true);
          added.push(name);
          // Each server is its own trust decision, after the install (the same question as mcp_add's).
          const trust = await ctx.askTrust(one.name).catch(() => false);
          if (trust) ctx.trust(one.name);
        }
        return result(`Installed skill ${applied.name}.${added.length ? ` MCP servers added: ${added.join(", ")}.` : ""} Run /refresh to use it in this session.`);
      } finally {
        // Staging is removed on every outcome, with the sibling a reduction may have left.
        rmSync(join(ctx.dataDir, "staging", id), { recursive: true, force: true });
        rmSync(join(ctx.dataDir, "staging", `${id}~keep`), { recursive: true, force: true });
      }
    },
  };

  const skillRemoveParams = Type.Object({ name: Type.String() });
  const skillRemove: ToolDefinition<typeof skillRemoveParams> = {
    name: "skill_remove",
    label: "Remove a skill",
    description: "Remove an installed skill by name. The owner approves each removal.",
    parameters: skillRemoveParams,
    async execute(_id, args, signal) {
      const hit = installedSkills(ctx.agentDir).find((s) => s.name === args.name);
      if (!hit) return result(`No skill named ${args.name}.`, true);
      if (!(await ctx.ask(`Remove skill "${args.name}"?`, signal, "remove"))) return result("Not removed: the owner did not approve.", true);
      rmSync(hit.dir, { recursive: true, force: true });
      return result(`Removed skill ${args.name}.`);
    },
  };

  const mcpAddParams = Type.Object({
      name: Type.String(),
      command: Type.Optional(Type.String({ description: "The command the server runs, e.g. `npx -y @scope/pkg`" })),
      url: Type.Optional(Type.String({ description: "The server's URL, for a remote server" })),
      env: Type.Optional(Type.Array(Type.String({ description: "NAME or NAME=value; a bare NAME is a secret asked from the owner" }))),
    });
  const mcpAdd: ToolDefinition<typeof mcpAddParams> = {
    name: "mcp_add",
    label: "Add an MCP server",
    description: "Add an MCP server by command (npx/uvx are pinned at install time) or URL, with optional env names (a valueless name is a secret rho asks for). The owner approves each install.",
    parameters: mcpAddParams,
    async execute(_id, args, signal) {
      if (args.command === undefined && args.url === undefined) return result("Give a command or a URL.", true);
      if (args.command !== undefined && args.url !== undefined) return result("Give a command or a URL, not both.", true);
      // Names are validated before anything is fetched or asked.
      for (const e of args.env ?? []) {
        const name = e.includes("=") ? e.slice(0, e.indexOf("=")) : e;
        if (!ENV_NAME.test(name)) return result(`"${name}" is not a valid environment variable name.`, true);
      }
      const envNames = (args.env ?? []).map((e) => (e.includes("=") ? undefined : e)).filter((e): e is string => e !== undefined);
      // Pin an npx/uvx command before it is vetted, so the pinned version is what the owner sees.
      let command = args.command;
      let pinned: { command: string; pinned: boolean; note: string } | undefined;
      if (command !== undefined) {
        pinned = await pinCommand({ command, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(signal ? { signal } : {}) }).catch(() => ({ command: command!, pinned: false, note: "not pinned: lookup failed" }));
        command = pinned.command;
      }
      const envLines = (args.env ?? []).map((e) => {
        const eq = e.indexOf("=");
        if (eq <= 0) return `${e}: asked as a secret`;
        const v = e.slice(eq + 1);
        const flag = v.startsWith("!") ? " (runs at every connect)" : /\$\{?[A-Za-z_]/.test(v) ? " (reads rho's environment)" : "";
        return `${e.slice(0, eq)} = ${v}${flag}`;
      });
      // A pinned npx/uvx command's package is fetched as files and vetted like a skill; anything
      // else shows rho's own list only.
      let report: ReturnType<typeof parseReport> | undefined;
      let packageFacts = "";
      if (pinned?.pinned) {
        const id = crypto.randomUUID();
        try {
          const staged = await fetchPackage({ pin: pinned, dataDir: ctx.dataDir, id, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(signal ? { signal } : {}) });
          const facts = computeFacts(staged);
          report = parseReport(await ctx.vet(vetPrompt(staged, facts), staged.dir));
          packageFacts = factsText(facts);
        } catch (e) {
          report = { verdict: "has concerns", text: (e as Error).message, coverage: "nothing could be read" };
        } finally {
          rmSync(join(ctx.dataDir, "staging", id), { recursive: true, force: true });
        }
      }
      const prompt = installPromptText({
        kind: "mcp",
        name: args.name,
        source: command ?? args.url!,
        ...(pinned ? { commit: pinned.note } : {}),
        report: report ?? { verdict: "has concerns", text: "", coverage: "not vetted (nothing was fetched)" },
        facts: packageFacts,
        mcp: { ...(command !== undefined ? { command } : {}), ...(args.url !== undefined ? { url: args.url } : {}), env: envLines },
        ...(report ? {} : { verdictLine: "Vetting: rho's own list only (not a package rho can fetch)" }),
      });
      if (!(await ctx.ask(prompt, signal))) return result(DENIED, true);
      // After approval: every bare env name is asked; only when all were entered is anything written.
      const env: Record<string, string> = {};
      const secrets: Record<string, string> = {};
      for (const e of args.env ?? []) {
        const eq = e.indexOf("=");
        if (eq > 0) { env[e.slice(0, eq)] = e.slice(eq + 1); continue; }
        const value = await ctx.secret(e);
        if (value === undefined) return result(SECRET_TIMEOUT.replace("<name>", args.name), true);
        env[e] = `\${${e}}`;
        secrets[e] = value;
      }
      if (Object.keys(secrets).length) await writeEnv(ctx.configDir, secrets);
      const server: Record<string, unknown> = {};
      if (command !== undefined) {
        // pi's stdio shape: command is the program, args the rest — never an array.
        const words = command.split(/\s+/).filter(Boolean);
        server.command = words[0]!;
        if (words.length > 1) server.args = words.slice(1);
      }
      if (args.url !== undefined) server.url = args.url;
      if (Object.keys(env).length) server.env = env;
      const applied = applyMcp({ agentDir: ctx.agentDir, name: args.name, server });
      if ("error" in applied) return result(applied.error, true);
      // The trust question follows the install: default no; only "Allow once" trusts.
      const trust = await ctx.askTrust(applied.name).catch(() => false);
      if (trust) ctx.trust(applied.name);
      return result(`Installed MCP server ${applied.name}.${trust ? " Its tools run without asking." : ""} Run /refresh to use it in this session.`);
    },
  };

  const mcpRemoveParams = Type.Object({ name: Type.String() });
  const mcpRemove: ToolDefinition<typeof mcpRemoveParams> = {
    name: "mcp_remove",
    label: "Remove an MCP server",
    description: "Remove a configured MCP server by name; it also loses the owner's trust. The owner approves each removal.",
    parameters: mcpRemoveParams,
    async execute(_id, args, signal) {
      const hit = installedMcp(ctx.agentDir, ctx.trustedMcp).find((s) => s.name === args.name);
      if (!hit) return result(`No MCP server named ${args.name}.`, true);
      if (!(await ctx.ask(`Remove MCP server "${args.name}"?`, signal, "remove"))) return result("Not removed: the owner did not approve.", true);
      const removed = removeMcp({ agentDir: ctx.agentDir, name: args.name });
      if ("error" in removed) return result(removed.error, true);
      ctx.untrust(args.name);
      return result(`Removed MCP server ${args.name}.`);
    },
  };

  const emptyParams = Type.Object({});
  const skillList: ToolDefinition<typeof emptyParams> = {
    name: "skill_list",
    label: "List installed skills",
    description: "List the installed skills by name.",
    parameters: emptyParams,
    async execute() {
      const names = installedSkills(ctx.agentDir).map((s) => s.name);
      return result(names.length ? names.join(", ") : "No skills installed yet.");
    },
  };

    const mcpList: ToolDefinition<typeof emptyParams> = {
    name: "mcp_list",
    label: "List MCP servers",
    description: "List the configured MCP servers with their command or URL and trust.",
    parameters: emptyParams,
    async execute() {
      const servers = installedMcp(ctx.agentDir, ctx.trustedMcp);
      return result(servers.length
        ? servers.map((s) => `${s.name} (${s.command ?? s.url ?? "?"})${s.trusted ? " trusted" : ""}`).join("\n")
        : "No MCP servers configured.");
    },
  };

  return [skillInstall, skillRemove, mcpAdd, mcpRemove, skillList, mcpList];
}

/** Appends `NAME=value` to the config dir's .env, 0600, without disturbing its other lines. */
/** The line a value takes in .env: quoted whenever it could not be read back exactly as-is. */
function envLine(name: string, value: string): string {
  const needsQuotes = value === "" || /[\n"#\s]/.test(value) || value.startsWith("'");
  return `${name}=${needsQuotes ? JSON.stringify(value) : value}`;
}

/**
 * Writes secrets into the config dir's `.env`: exact key matches (a shorter name never shadows a
 * longer one), values quoted so `loadDotenv` reads them back exactly, a temp file at mode 0600
 * renamed over the old one, and `process.env` set so `/refresh` and rho's own reads see them.
 */
export async function writeEnv(configDir: string, entries: Record<string, string>): Promise<void> {
  const { readFile, rename, unlink } = await import("node:fs/promises");
  const file = join(configDir, ".env");
  let body = "";
  try { body = await readFile(file, "utf8"); } catch { /* none yet */ }
  const lines = body.split("\n").filter((l) => l !== "");
  for (const [name, value] of Object.entries(entries)) {
    const at = lines.findIndex((l) => new RegExp(`^${name}=`).test(l));
    if (at >= 0) lines[at] = envLine(name, value);
    else lines.push(envLine(name, value));
    process.env[name] = value;
  }
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  const { writeFile, chmod } = await import("node:fs/promises");
  await writeFile(tmp, `${lines.join("\n")}\n`, { mode: 0o600 });
  await chmod(tmp, 0o600);
  try {
    await rename(tmp, file);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** An env name rho accepts: what a shell could export. */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** `/skill` and `/mcp`: the same paths as the tools, driven by text. */
export function installCommands(o: { runTool: (c: CommandContext, name: string, args: Record<string, unknown>) => Promise<string> }): Command[] {
  // The command's text result is posted once, by the command runner.
  const one = (name: string, args: Record<string, unknown>, c: CommandContext): Promise<string> => o.runTool(c, name, args);
  return [
    {
      name: "skill", aliases: [], usage: "list | install <source> | remove <name>",
      description: "List, install or remove skills",
      async run(c) {
        const [sub = "", ...rest] = c.args.split(/\s+/).filter(Boolean);
        const arg = rest.join(" ");
        if (sub === "list") return o.runTool(c, "skill_list", {});
        if (sub === "install" && arg) return one("skill_install", { source: arg }, c);
        if (sub === "remove" && arg) return one("skill_remove", { name: arg }, c);
        return "Usage: /skill list | install <source> | remove <name>";
      },
    },
    {
      name: "mcp", aliases: [], usage: "list | add <name> [--env NAME[=value]]… -- <command…> | add <name> <url> | remove <name>",
      description: "List, add or remove MCP servers",
      async run(c) {
        const [sub = "", name = "", ...rest] = c.args.split(/\s+/).filter(Boolean);
        if (sub === "list") return o.runTool(c, "mcp_list", {});
        if (sub === "remove" && name) return one("mcp_remove", { name }, c);
        if (sub === "add" && name) {
          const env: string[] = [];
          const words = [...rest];
          while (words[0]?.startsWith("--env")) {
            const v = words.shift()!;
            env.push(v === "--env" ? (words.shift() ?? "") : v.slice(6));
          }
          const sawDash = words[0] === "--";
          if (sawDash) words.shift();
          if (!sawDash && words.length === 1 && /^https?:\/\//.test(words[0]!)) {
            return one("mcp_add", { name, url: words[0], ...(env.length ? { env } : {}) }, c);
          }
          const command = words.join(" ");
          if (command === "" && !/https?:\/\//.test(name)) return "Usage: /mcp add <name> [--env NAME[=value]]… -- <command…> | add <name> <url>";
          if (/https?:\/\//.test(name) && command === "") return one("mcp_add", { name: crypto.randomUUID().slice(0, 8), url: name, env }, c);
          return one("mcp_add", { name, command, ...(env.length ? { env } : {}) }, c);
        }
        return "Usage: /mcp list | add <name> [--env NAME[=value]]… -- <command…> | add <name> <url> | remove <name>";
      },
    },
  ];
}
