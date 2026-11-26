/** The install tools and commands, bound per caller: each asks, takes secrets and vets where its caller is. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { join } from "node:path";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Command, CommandContext } from "../gateway/commands.ts";
import { ENV_KEY_RE, loadDotenv, quoteEnvValue } from "../config/load.ts";
import { parseSource, type Source } from "./source.ts";
import { fetchToStaging } from "./fetch.ts";
import { reducePlugin } from "./plugin.ts";
import { pinCommand, type FetchLike, type PinResult } from "./pin.ts";
import { fetchPackage, notACommandOf } from "./package.ts";
import { computeFacts, envValueFlag, factsText, parseReport, vetPrompt, type VetFacts, type VetReport, type VetVerdict } from "./vet.ts";
import { applyMcp, applySkill, checkMcpSlot, installPromptText, removeMcp } from "./apply.ts";
import type { Staged } from "./fetch.ts";
import { installedMcp, installedSkills } from "./inventory.ts";
import { ENV_NAME, passesToEveryServer } from "../mcp-exec.ts";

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
  ask(prompt: string, signal?: AbortSignal, action?: "install" | "remove", fullDetail?: string): Promise<boolean>;
  /** Asks the owner for a secret; resolves undefined when not entered (the platform's input). */
  secret(name: string): Promise<string | undefined>;
  /** Asks the trust question after an install; resolves true only on "Allow once". */
  askTrust(name: string, signal?: AbortSignal): Promise<boolean>;
  /** Adds the server to trusted_mcp (rewriting the config) and to the live list. */
  trust(name: string): void;
  /** Drops the server from trusted_mcp and the live list. */
  untrust(name: string): void;
  /** The network, for a SKILL.md URL and a registry lookup; the default is the real one. Tests inject it. */
  fetch?: typeof fetch & FetchLike;
  /** Env names reserved by rho, `.env` or runtime; colliding secret names are refused before fetching. */
  reservedEnv?: () => readonly string[];
  /** Whether the calling context has an owner watching; unattended runs deny before fetching. */
  attended?: () => boolean;
}

const DENIED = "Not installed: the owner did not approve.";
const SECRET_TIMEOUT = "A secret for <name> was not entered in time; nothing was written.";
const ALLOWED_PLUGIN_SERVER_KEYS = new Set(["command", "args", "env", "url", "headers"]);
const RESERVED_OS_ENV = new Set(["PWD", "OLDPWD"]);
/** An HTTP header name: RFC 9110 token characters. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const VERDICT_RANK: Record<VetVerdict, number> = { "looks fine": 0, "has concerns": 1, dangerous: 2 };
const worseVerdict = (a: VetVerdict, b: VetVerdict): VetVerdict => (VERDICT_RANK[a] >= VERDICT_RANK[b] ? a : b);

/** Checks whether a bare secret name collides with rho's own env, `.env`, or `process.env`. */
function envCollision(ctx: InstallContext, name: string): string | undefined {
  const fromDotenv = loadDotenv(join(ctx.configDir, ".env"), {});
  const reserved = ctx.reservedEnv?.() ?? [];
  // A name mcp-exec passes to every server would hand this secret to all of them.
  const collides = passesToEveryServer(name)
    || RESERVED_OS_ENV.has(name)
    || name.startsWith("RHO_")
    || name.startsWith("PI_")
    || name === "DISCORD_BOT_TOKEN"
    || reserved.includes(name)
    || fromDotenv.includes(name)
    || process.env[name] !== undefined;
  return collides ? `"${name}" is already in use; choose another name.` : undefined;
}

/** Validates a plugin's `.mcp.json` servers before vetting or writing anything. */
function validatePluginServers(agentDir: string, servers: Record<string, unknown>): string | undefined {
  for (const [name, raw] of Object.entries(servers)) {
    const slotErr = checkMcpSlot(agentDir, name);
    if (slotErr) return slotErr;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return `The plugin's server ${name} is not a server object.`;
    }
    const obj = raw as Record<string, unknown>;
    for (const field of Object.keys(obj)) {
      if (!ALLOWED_PLUGIN_SERVER_KEYS.has(field)) {
        return `The plugin's server ${name} sets ${field}, which rho does not install.`;
      }
    }
    for (const mapKey of ["env", "headers"] as const) {
      const m = obj[mapKey];
      if (m !== undefined) {
        if (typeof m !== "object" || m === null || Array.isArray(m) || Object.values(m).some((v) => typeof v !== "string")) {
          return `The plugin's server ${name} sets an invalid ${mapKey} map.`;
        }
        // An env name becomes a `--keep` word of mcp-exec's launch line; a header name goes on the wire.
        const nameOk = mapKey === "env" ? (k: string) => ENV_NAME.test(k) : (k: string) => HEADER_NAME.test(k);
        if (Object.keys(m).some((k) => !nameOk(k))) return `The plugin's server ${name} sets an invalid ${mapKey} name.`;
      }
    }
    if (obj.command !== undefined && typeof obj.command !== "string" && !(Array.isArray(obj.command) && obj.command.every((x) => typeof x === "string"))) {
      return `The plugin's server ${name} has an invalid command.`;
    }
    if (obj.args !== undefined && !(Array.isArray(obj.args) && obj.args.every((x) => typeof x === "string"))) {
      return `The plugin's server ${name} has an invalid args.`;
    }
    if (obj.url !== undefined && typeof obj.url !== "string") {
      return `The plugin's server ${name} has an invalid url.`;
    }
  }
  return undefined;
}

/** One install's shared flow: fetch, reduce, validate plugin servers, vet, build prompt. */
async function stageAndVet(ctx: InstallContext, source: Source, id: string, signal?: AbortSignal): Promise<
  | { ok: true; staged: Staged; report: VetReport; prompt: { detail: string; fullDetail?: string }; manifest: string }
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

  // Validate plugin servers (allowed keys, server names, mcp.json collisions) before vetting or writing anything.
  const servers = (staged.mcpJson as { mcpServers?: Record<string, unknown> } | undefined)?.mcpServers;
  const pluginNotes: string[] = [];
  const extraReports: string[] = [];
  const coverages: string[] = [];
  let extraVerdict: VetVerdict = "looks fine";

  if (servers) {
    const err = validatePluginServers(ctx.agentDir, servers);
    if (err) return { ok: false, error: err };

    for (const [srvName, raw] of Object.entries(servers)) {
      const s = raw as { command?: string | string[]; args?: string[]; url?: string };
      if (s.command === undefined) continue;
      // The args array is pinned and vetted as written: never joined and re-split on whitespace.
      const argv = Array.isArray(s.command) ? s.command : [s.command, ...(s.args ?? [])];
      const pin: PinResult = await pinCommand({ argv, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(signal ? { signal } : {}) })
        .catch(() => ({ command: argv.join(" "), pinned: false, note: "not pinned: lookup failed" }));
      if (pin.pinned && pin.argv !== undefined) {
        s.command = pin.argv[0]!;
        if (pin.argv.length > 1) s.args = pin.argv.slice(1);
        else delete s.args;
      }
      if (pin.package) {
        const pkgId = crypto.randomUUID();
        try {
          const pkgStaged = await fetchPackage({ pin, dataDir: ctx.dataDir, id: pkgId, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(signal ? { signal } : {}) });
          // With -p/--from, what runs must be one of the fetched package's commands, else nothing here is vetted.
          const notOwn = notACommandOf(pin, pkgStaged.dir);
          if (notOwn !== undefined) {
            extraVerdict = worseVerdict(extraVerdict, "has concerns");
            pluginNotes.push(`server ${srvName}: not vetted (${notOwn})`);
            continue;
          }
          const pkgFacts = computeFacts(pkgStaged);
          const pkgVetText = await ctx.vet(vetPrompt(pkgStaged, pkgFacts), pkgStaged.dir).catch(() => "The vetting model could not be reached.\nVERDICT: has concerns");
          const pkgReport = parseReport(pkgVetText);
          extraVerdict = worseVerdict(extraVerdict, pkgReport.verdict);
          pluginNotes.push(`server ${srvName}: vetted ${pin.package.name}@${pin.package.version} (${pkgStaged.archiveFile}: ${pkgReport.verdict})`);
          if (pkgReport.text) extraReports.push(`[${srvName}: ${pin.package.name}@${pin.package.version}]\n${pkgReport.text}`);
          coverages.push(`${srvName}: ${pkgReport.coverage}`);
        } catch (e) {
          extraVerdict = worseVerdict(extraVerdict, "has concerns");
          pluginNotes.push(`server ${srvName}: vetting failed (${(e as Error).message})`);
        } finally {
          rmSync(join(ctx.dataDir, "staging", pkgId), { recursive: true, force: true });
        }
      } else {
        pluginNotes.push(`server ${srvName}: not pinned, not vetted${pin.unvettable ? ` (${pin.unvettable})` : ""}`);
      }
    }
  }

  const facts = computeFacts(staged);
  const vetText = await ctx.vet(vetPrompt(staged, facts), staged.dir).catch(() => "The vetting model could not be reached.\nVERDICT: has concerns");
  const skillReport = parseReport(vetText);
  const report: VetReport = {
    verdict: worseVerdict(skillReport.verdict, extraVerdict),
    text: [skillReport.text, ...extraReports].filter(Boolean).join("\n\n"),
    coverage: [skillReport.coverage, ...coverages].join("; ").slice(0, 200),
  };
  // The manifest the prompt's facts were computed from: applySkill refuses if the staging changed since.
  const prompt = installPromptText({
    kind: "skill", name: staged.skills[0]!.name, source: sourceUrl(source),
    ...(source.kind === "git" && source.path !== undefined ? { path: source.path } : {}),
    commit: staged.commit, report, facts: factsText(facts), vetFacts: facts,
    ...(pluginNotes.length ? { mcp: { notes: pluginNotes } } : {}),
    ...(staged.skipped.length ? { skipped: staged.skipped } : {}),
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
      if (ctx.attended && !ctx.attended()) return result(DENIED, true);
      const source = parseSource(args.source, (p) => existsSync(p));
      if ("error" in source) return result(source.error, true);
      const id = crypto.randomUUID();
      try {
        const r = await stageAndVet(ctx, source, id, signal);
        if (!r.ok) return result(r.error, true);
        if (!(await ctx.ask(r.prompt.detail, signal, "install", r.prompt.fullDetail))) return result(DENIED, true);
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
          const trust = await ctx.askTrust(one.name, signal).catch(() => false);
          if (trust) ctx.trust(one.name);
          else ctx.untrust(one.name);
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
      if (ctx.attended && !ctx.attended()) return result("Not removed: the owner did not approve.", true);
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
      if (ctx.attended && !ctx.attended()) return result(DENIED, true);
      if (args.command === undefined && args.url === undefined) return result("Give a command or a URL.", true);
      if (args.command !== undefined && args.url !== undefined) return result("Give a command or a URL, not both.", true);
      // Checks first: server name, mcp.json collision, env names and secret-name collisions before anything is fetched or asked.
      const slotErr = checkMcpSlot(ctx.agentDir, args.name);
      if (slotErr) return result(slotErr, true);
      for (const e of args.env ?? []) {
        const eq = e.indexOf("=");
        const name = eq >= 0 ? e.slice(0, eq) : e;
        if (!ENV_NAME.test(name)) return result(`"${name}" is not a valid environment variable name.`, true);
        if (eq < 0) {
          const collision = envCollision(ctx, name);
          if (collision) return result(collision, true);
        }
      }
      // Pin an npx/uvx command before it is vetted, so the pinned version is what the owner sees.
      let command = args.command;
      let pinned: PinResult | undefined;
      if (command !== undefined) {
        pinned = await pinCommand({ command, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(signal ? { signal } : {}) })
          .catch(() => ({ command: command!, pinned: false, note: "not pinned: lookup failed" }));
        command = pinned.command;
      }
      const envLines = (args.env ?? []).map((e) => {
        const eq = e.indexOf("=");
        if (eq <= 0) return `${e}: asked as a secret`;
        const v = e.slice(eq + 1);
        return `${e.slice(0, eq)} = ${v}${envValueFlag(v)}`;
      });
      // A pinned (or already-versioned) npx/uvx command's package is fetched as files and vetted like a skill;
      // anything else shows rho's own list only (or why it is not vetted).
      let report: VetReport | undefined;
      let packageFacts = "";
      let packageVetFacts: VetFacts | undefined;
      const packageNotes: string[] = [];
      if (pinned?.package) {
        const id = crypto.randomUUID();
        try {
          const staged = await fetchPackage({ pin: pinned, dataDir: ctx.dataDir, id, ...(ctx.fetch ? { fetch: ctx.fetch } : {}), ...(signal ? { signal } : {}) });
          // With -p/--from, what runs must be one of the fetched package's commands, else the command is unvettable.
          const notOwn = notACommandOf(pinned, staged.dir);
          if (notOwn !== undefined) pinned = { ...pinned, unvettable: notOwn };
          else {
            packageVetFacts = computeFacts(staged);
            packageNotes.push(`package file: ${staged.archiveFile}`);
            const vetText = await ctx.vet(vetPrompt(staged, packageVetFacts), staged.dir)
              .catch(() => "The vetting model could not be reached.\nVERDICT: has concerns");
            report = parseReport(vetText);
            packageFacts = factsText(packageVetFacts);
          }
        } catch (e) {
          report = { verdict: "has concerns", text: (e as Error).message, coverage: "nothing could be read" };
        } finally {
          rmSync(join(ctx.dataDir, "staging", id), { recursive: true, force: true });
        }
      }
      const unvettableLine = pinned?.unvettable ? `Vetting: not vetted: ${pinned.unvettable}` : undefined;
      const prompt = installPromptText({
        kind: "mcp",
        name: args.name,
        source: command ?? args.url!,
        ...(pinned ? { commit: pinned.note } : {}),
        report: report ?? { verdict: "has concerns", text: "", coverage: pinned?.unvettable ? `not vetted (${pinned.unvettable})` : "not vetted (nothing was fetched)" },
        facts: packageFacts,
        ...(packageVetFacts ? { vetFacts: packageVetFacts } : {}),
        mcp: {
          ...(command !== undefined ? { command } : {}),
          ...(args.url !== undefined ? { url: args.url } : {}),
          env: envLines,
          ...(packageNotes.length ? { notes: packageNotes } : {}),
        },
        ...(report ? {} : { verdictLine: unvettableLine ?? "Vetting: rho's own list only (not a package rho can fetch)" }),
      });
      if (!(await ctx.ask(prompt.detail, signal, "install", prompt.fullDetail))) return result(DENIED, true);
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
      if (Object.keys(secrets).length) {
        // The names were checked before anything was asked; another install may have written one since.
        try {
          await writeEnv(ctx.configDir, secrets, { collision: (n) => envCollision(ctx, n) });
        } catch (e) {
          return result((e as Error).message, true);
        }
      }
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
      // The trust question follows the install: default no; only "Allow once" trusts (otherwise stale trust is dropped).
      const trust = await ctx.askTrust(applied.name, signal).catch(() => false);
      if (trust) ctx.trust(applied.name);
      else ctx.untrust(applied.name);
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
      if (ctx.attended && !ctx.attended()) return result("Not removed: the owner did not approve.", true);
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

/** Env names `writeEnv` has put into `.env` and `process.env` during this run (only after the rename succeeded). */
const writtenSecrets = new Set<string>();
export function writtenEnvNames(): string[] {
  return [...writtenSecrets];
}

/**
 * Writes secrets into the config dir's `.env`: replaces every occurrence of each key (supporting `export`
 * and whitespace around `=`), quotes values with `quoteEnvValue` so `loadDotenv` round-trips them, keeps the
 * owner's other lines (blank ones too) and the file's line ending, writes through a 0600 temp file and rename,
 * and sets `process.env`, and adds the names to the hidden set, only after the rename succeeds.
 *
 * `collision` re-runs the install's name check against the `.env` and `process.env` of this moment, just before
 * the rename: a name another install wrote since the checks ran writes nothing and throws the collision message.
 * The read, the check, the rename and `process.env` run without an await between them (unless a test injects
 * `rename`), so two installs cannot interleave there.
 */
export async function writeEnv(
  configDir: string,
  entries: Record<string, string>,
  o?: { rename?: (from: string, to: string) => Promise<void>; collision?: (name: string) => string | undefined },
): Promise<void> {
  const file = join(configDir, ".env");
  let body = "";
  try { body = readFileSync(file, "utf8"); } catch { /* none yet */ }
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  let lines = body === "" ? [] : body.split(/\r?\n/);
  // A final line break leaves one empty element: it is the file's last eol, not a blank line of the owner's.
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  for (const [name, value] of Object.entries(entries)) {
    const formatted = `${name}=${quoteEnvValue(value)}`;
    let replaced = false;
    const next: string[] = [];
    for (const l of lines) {
      const m = ENV_KEY_RE.exec(l);
      if (m?.[1] === name) {
        if (!replaced) { next.push(formatted); replaced = true; }
      } else {
        next.push(l);
      }
    }
    if (!replaced) next.push(formatted);
    lines = next;
  }
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, `${lines.join(eol)}${eol}`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  try {
    for (const name of Object.keys(entries)) {
      const clash = o?.collision?.(name);
      if (clash !== undefined) throw new Error(clash);
    }
    if (o?.rename) await o.rename(tmp, file);
    else renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  // Only a name that is now in .env joins the hidden set, in the same step as process.env.
  for (const [name, value] of Object.entries(entries)) {
    writtenSecrets.add(name);
    process.env[name] = value;
  }
}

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
