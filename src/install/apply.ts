/** Writing an approved install into the agent dir (plan 4, task 5). */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inside, notPlainName, plainName } from "./source.ts";
import type { Staged } from "./fetch.ts";
import { createHash } from "node:crypto";

/** A sha256 over the sorted path, size and content of every staged file (mirrors vet.ts). */
function manifestOf(dir: string, base = ""): string {
  const entries: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      if (name === ".git") continue;
      const full = join(d, name);
      const path = rel === "" ? name : `${rel}/${name}`;
      const st = statSync(full);
      if (st.isDirectory()) walk(full, path);
      else entries.push(`${path}\0${st.size}\0${createHash("sha256").update(readFileSync(full)).digest("hex")}`);
    }
  };
  walk(dir, base);
  return createHash("sha256").update(entries.sort().join("\0")).digest("hex");
}
import type { VetReport } from "./vet.ts";

/** Copies the staged skill into `<agentDir>/skills/<name>`; a name that exists is refused. */
export function applySkill(o: { staged: Staged; agentDir: string; name?: string; manifest?: string }): { name: string } | { error: string } {
  const skill = o.staged.skills[0]!;
  const name = o.name ?? skill.name;
  // The name is a path under skills/: only a plain one is written (fetch checked it; this is the last door).
  if (!plainName(name)) return { error: notPlainName(name) };
  const skills = join(o.agentDir, "skills");
  const dest = join(skills, name);
  const from = skill.dir === "." ? o.staged.dir : join(o.staged.dir, skill.dir);
  if (!inside(skills, dest) || dest === skills || !inside(o.staged.dir, from)) return { error: notPlainName(name) };
  // What the prompt showed is what lands: the staging is re-hashed and compared with the vetted manifest.
  if (o.manifest !== undefined && manifestOf(o.staged.dir) !== o.manifest) {
    return { error: "The staged files changed after vetting; nothing was installed." };
  }
  if (existsSync(dest)) return { error: `A skill named ${name} is already installed; remove it first.` };
  mkdirSync(dest, { recursive: true });
  // Links were refused at fetch; .git is never installed.
  cpSync(from, dest, { recursive: true, dereference: false, filter: (src) => basename(src) !== ".git" });
  return { name };
}

const MCP_NAME = /^[A-Za-z0-9_-]+$/;

/** pi does not expand `$$`; a literal value's dollars are doubled so the server sees them as written. */
export function escapeEnvValue(v: string): string {
  // split/join: replaceAll treats `$$` in the replacement as an escape for one `$` in Bun 1.4.4.
  return v.split("$").join("$$");
}

/** Whether a value is rho's own `${NAME}` reference to a secret, which pi must expand unescaped. */
export function isEnvReference(v: string): boolean {
  return /^\$\{[A-Z_][A-Z0-9_]*\}$/.test(v);
}

/** Merges a server into `mcp.json`, keeping its other keys and servers; a name that exists is refused. */
export function applyMcp(o: { agentDir: string; name: string; server: Record<string, unknown> }): { name: string } | { error: string } {
  if (!MCP_NAME.test(o.name)) return { error: `The MCP server name "${o.name}" may use only letters, digits, "_" and "-".` };
  const server = { ...o.server };
  if (server.env !== undefined && typeof server.env === "object" && !Array.isArray(server.env)) {
    // A `!command` runs as pi writes it, so its dollars are not doubled; a literal value is escaped.
    server.env = Object.fromEntries(Object.entries(server.env as Record<string, unknown>).map(([k, v]) =>
      [k, typeof v === "string" && !isEnvReference(v) && !v.startsWith("!") ? escapeEnvValue(v) : v]));
  }
  const file = join(o.agentDir, "mcp.json");
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    } catch {
      return { error: `mcp.json is not valid JSON; fix it first.` };
    }
  }
  const servers = (doc.mcpServers ?? {}) as Record<string, unknown>;
  if (servers[o.name] !== undefined) return { error: `An MCP server named ${o.name} is already configured.` };
  servers[o.name] = server;
  doc.mcpServers = servers;
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { name: o.name };
}

/** Removes a server from `mcp.json`; a missing one is an error. */
export function removeMcp(o: { agentDir: string; name: string }): { name: string } | { error: string } {
  const file = join(o.agentDir, "mcp.json");
  if (!existsSync(file)) return { error: `No MCP server named ${o.name}.` };
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return { error: `mcp.json is not valid JSON; fix it first.` };
  }
  const servers = (doc.mcpServers ?? {}) as Record<string, unknown>;
  if (servers[o.name] === undefined) return { error: `No MCP server named ${o.name}.` };
  delete servers[o.name];
  doc.mcpServers = servers;
  writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`);
  return { name: o.name };
}

/**
 * The install prompt's layout, per plan 5's Global Constraints: the head line, rho's list whole
 * (including an MCP server's command, URL and environment entries), the vetting verdict, as much of
 * the report as fits, then the coverage. rho's list is never cut; the report is, so the whole stays
 * within 1800 characters (Discord's 2000 limit, minus the label). If rho's list alone exceeds that,
 * it is still shown whole, the report is dropped, and the platform's own limit applies.
 */
export function installPromptText(o: {
  kind: "skill" | "mcp";
  name: string;
  source: string;
  path?: string;
  commit?: string;
  report: VetReport;
  /** rho's own list, rendered whole by factsText. */
  facts: string;
  /** For a server: its command or URL and each environment entry, part of rho's list. */
  mcp?: { command?: string; url?: string; env?: string[] };
  /** The vetting line when no vetting run happened (an unpinned server): rho's list only. */
  verdictLine?: string;
  /** A plugin's parts rho dropped, named in rho's list. */
  skipped?: string[];
}): string {
  const at = o.commit !== undefined ? ` @ ${o.commit}` : " @ unversioned";
  const head = `🔍 Install ${o.kind === "skill" ? "skill" : "MCP server"} "${o.name}" from ${o.source}${o.path !== undefined ? `#${o.path}` : ""}${at}`;
  const list = [
    ...(o.facts === "" ? [] : ["rho's list:", o.facts]),
    ...(o.mcp?.command !== undefined ? [`Command: ${o.mcp.command}`] : []),
    ...(o.mcp?.url !== undefined ? [`URL: ${o.mcp.url}`] : []),
    ...(o.mcp?.env ?? []).map((e) => `Environment: ${e}`),
    ...(o.skipped?.length ? [`skipped: ${o.skipped.join(", ")}`] : []),
  ].join("\n");
  const verdict = o.verdictLine ?? (o.report.verdict === "dangerous" ? "Vetting: ⚠️ dangerous" : `Vetting: ${o.report.verdict}`);
  const coverage = `Coverage: ${o.report.coverage}`;
  // Without a report the whole is this; a report (indented two spaces, one newline per line) is cut to fit.
  const base = [head, ...(list === "" ? [] : [list]), verdict, coverage].join("\n").length;
  let room = 1800 - base;
  let report = "";
  if (room > 0 && o.report.text !== "") {
    let text = o.report.text;
    for (;;) {
      const lines = text.split("\n").length;
      if (text.length + 2 * lines + 1 <= room) { report = text; break; }
      // Over budget: drop the excess from the tail, then re-count the lines it removed.
      const excess = text.length + 2 * lines + 1 - room;
      if (text.length <= excess) break;
      text = text.slice(0, text.length - excess);
    }
  }
  const out = [head, ...(list === "" ? [] : [list]), verdict];
  if (report !== "") out.push(...report.split("\n").map((l) => (l === "" ? "" : `  ${l}`)));
  out.push(coverage);
  return out.join("\n");
}
