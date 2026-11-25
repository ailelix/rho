/** Writing an approved install into the agent dir (plan 4, task 5). */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inside, notPlainName, plainName } from "./source.ts";
import type { Staged } from "./fetch.ts";
import { manifestOf, type VetFacts, type VetReport } from "./vet.ts";
import { wrapMcpCommand } from "../mcp-exec.ts";
import { visible } from "../utils/visible.ts";

/** Whether any entry under `dir` (excluding `.git`) is not a regular file or directory. */
function hasNonRegular(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      if (hasNonRegular(full)) return true;
    } else if (!st.isFile()) {
      return true;
    }
  }
  return false;
}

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
  // What the prompt showed is what lands: the staging is re-hashed via lstat and compared with the vetted manifest.
  if (o.manifest !== undefined && manifestOf(o.staged.dir) !== o.manifest) {
    return { error: "The staged files changed after vetting; nothing was installed." };
  }
  if (hasNonRegular(from)) {
    return { error: "The staged files changed after vetting; nothing was installed." };
  }
  if (existsSync(dest)) return { error: `A skill named ${name} is already installed; remove it first.` };
  mkdirSync(dest, { recursive: true });
  // Links were refused at fetch; .git is never installed.
  cpSync(from, dest, { recursive: true, dereference: false, filter: (src) => basename(src) !== ".git" });
  return { name };
}

export const MCP_NAME = /^[A-Za-z0-9_-]+$/;

/** pi does not expand `$$`; a literal value's dollars are doubled so the server sees them as written. */
export function escapeEnvValue(v: string): string {
  // split/join: replaceAll treats `$$` in the replacement as an escape for one `$` in Bun 1.4.4.
  return v.split("$").join("$$");
}

/** Whether a value is rho's own `${NAME}` reference to a secret, which pi must expand unescaped. */
export function isEnvReference(v: string): boolean {
  return /^\$\{[A-Z_][A-Z0-9_]*\}$/.test(v);
}

function escapeStringRecord(raw: unknown): Record<string, unknown> | unknown {
  if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([k, v]) =>
    [k, typeof v === "string" && !isEnvReference(v) && !v.startsWith("!") ? escapeEnvValue(v) : v]));
}

/** Checks that an MCP server name is valid and not already configured in `mcp.json`. */
export function checkMcpSlot(agentDir: string, name: string): string | undefined {
  if (!MCP_NAME.test(name)) return `The MCP server name "${name}" may use only letters, digits, "_" and "-".`;
  const file = join(agentDir, "mcp.json");
  if (!existsSync(file)) return undefined;
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return "mcp.json is not valid JSON; fix it first.";
  }
  const servers = (doc.mcpServers ?? {}) as Record<string, unknown>;
  if (servers[name] !== undefined) return `An MCP server named ${name} is already configured.`;
  return undefined;
}

/** Merges a server into `mcp.json`, keeping its other keys and servers; a name that exists is refused. */
export function applyMcp(o: { agentDir: string; name: string; server: Record<string, unknown> }): { name: string } | { error: string } {
  const err = checkMcpSlot(o.agentDir, o.name);
  if (err) return { error: err };
  const server = { ...o.server };
  if (server.env !== undefined) server.env = escapeStringRecord(server.env);
  if (server.headers !== undefined) server.headers = escapeStringRecord(server.headers);
  // Every stdio server rho writes launches through `rho mcp-exec` so pi-mcp does not leak rho's process.env.
  if (server.command !== undefined) {
    const cmd = Array.isArray(server.command) ? String(server.command[0] ?? "") : String(server.command);
    const rawArgs = Array.isArray(server.command)
      ? server.command.slice(1).map(String)
      : Array.isArray(server.args) ? server.args.map(String) : [];
    const envNames = server.env && typeof server.env === "object" && !Array.isArray(server.env)
      ? Object.keys(server.env as Record<string, unknown>)
      : [];
    const wrapped = wrapMcpCommand(cmd, rawArgs, envNames);
    server.command = wrapped.command;
    server.args = wrapped.args;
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

export interface InstallPrompt {
  detail: string;
  fullDetail?: string;
}

const COMPACT_LIMIT = 1650;
const FULL_LIMIT = 256 * 1024;
const FILE_SUMMARY_N = 20;

function formatBytes(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

/**
 * The install prompt's layout (D1):
 * 1. header line (`🔍 Install …`)
 * 2. `rho's list:` in risk order (`Vetting:` verdict, `!command`s, `$`/`${…}` refs, command/URL,
 *    other env/headers/notes/servers, `scripts:`, `skipped:`, file summary of at most 20 files)
 * 3. model report (cut to fit within 1650 characters so Discord detached labels and TUI stay unclipped)
 * 4. `Coverage:`
 * 5. `(full list above)` when `fullDetail` is set.
 * Every untrusted string passes through `visible()`.
 */
export function installPromptText(o: {
  kind: "skill" | "mcp";
  name: string;
  source: string;
  path?: string;
  commit?: string;
  report: VetReport;
  /** Complete facts text (used in fullDetail, or when vetFacts is omitted). */
  facts: string;
  /** Structured facts for D1 risk-ordered compact list and file summary. */
  vetFacts?: VetFacts;
  /** For a server: its command or URL, env/header entries, and any pin/vetting notes. */
  mcp?: { command?: string; url?: string; env?: string[]; headers?: string[]; notes?: string[] };
  /** The vetting line when no vetting run happened (an unpinned server): rho's list only. */
  verdictLine?: string;
  /** A plugin's parts rho dropped, named in rho's list. */
  skipped?: string[];
}): InstallPrompt {
  const at = o.commit !== undefined ? ` @ ${visible(o.commit)}` : " @ unversioned";
  const head = `🔍 Install ${o.kind === "skill" ? "skill" : "MCP server"} "${visible(o.name)}" from ${visible(o.source)}${o.path !== undefined ? `#${visible(o.path)}` : ""}${at}`;
  const verdict = visible(o.verdictLine ?? (o.report.verdict === "dangerous" ? "Vetting: ⚠️ dangerous" : `Vetting: ${o.report.verdict}`));
  const coverage = visible(`Coverage: ${o.report.coverage}`);
  const reportRaw = visible(o.report.text.replace(/\r\n?/g, "\n"), true).trim();

  // Risk-ordered lines: !commands first, then $ refs, then command/URL, then rest, scripts, skipped.
  const isBang = (s: string) => s.includes("(runs at every connect)");
  const isRef = (s: string) => !isBang(s) && s.includes("(reads rho's environment)");
  const mcpEnv = o.mcp?.env ?? [];
  const mcpHeaders = o.mcp?.headers ?? [];
  const vfMcp = o.vetFacts?.mcp;

  const bangLines = [
    ...mcpEnv.filter(isBang).map((e) => visible(`Environment: ${e}`)),
    ...mcpHeaders.filter(isBang).map((h) => visible(`Header: ${h}`)),
    ...(vfMcp?.bangCommands ?? []).map((b) => visible(`runs at connect: ${b}`)),
  ];
  const refLines = [
    ...mcpEnv.filter(isRef).map((e) => visible(`Environment: ${e}`)),
    ...mcpHeaders.filter(isRef).map((h) => visible(`Header: ${h}`)),
    ...(vfMcp?.envRefs ?? []).map((r) => visible(`reads rho's environment: ${r}`)),
  ];
  const cmdUrlLines = [
    ...(o.mcp?.command !== undefined ? [visible(`Command: ${o.mcp.command}`)] : []),
    ...(o.mcp?.url !== undefined ? [visible(`URL: ${o.mcp.url}`)] : []),
    ...(vfMcp?.commands ?? []).map((c) => visible(`command ${c}`)),
    ...(vfMcp?.urls ?? []).map((u) => visible(`url ${u}`)),
  ];
  const otherLines = [
    ...mcpEnv.filter((e) => !isBang(e) && !isRef(e)).map((e) => visible(`Environment: ${e}`)),
    ...mcpHeaders.filter((h) => !isBang(h) && !isRef(h)).map((h) => visible(`Header: ${h}`)),
    ...(vfMcp?.envEntries ?? []).filter((e) => !isBang(e) && !isRef(e)).map((e) => visible(`environment: ${e}`)),
    ...(vfMcp?.headerEntries ?? []).filter((h) => !isBang(h) && !isRef(h)).map((h) => visible(`header: ${h}`)),
    ...(o.mcp?.notes ?? []).map((n) => visible(n)),
    ...(vfMcp?.servers ?? []).map((s) => visible(s)),
  ];
  const scriptLines = o.vetFacts?.scripts.length ? [visible(`scripts: ${o.vetFacts.scripts.join(", ")}`)] : [];
  const skippedLines = o.skipped?.length ? [visible(`skipped: ${o.skipped.join(", ")}`)] : [];

  const coreRiskLines = [...bangLines, ...refLines, ...cmdUrlLines, ...otherLines, ...scriptLines, ...skippedLines];

  // File summary (when vetFacts is given) or raw facts lines (when caller only passed `facts`).
  let needsFull = false;
  let compactFileLines: string[] = [];
  let fullFileLines: string[] = [];

  if (o.vetFacts) {
    const files = o.vetFacts.files;
    fullFileLines = files.map((f) => visible(`${f.path} (${f.size})`));
    if (files.length > 0) {
      const total = formatBytes(files.reduce((n, f) => n + f.size, 0));
      const shown = files.slice(0, FILE_SUMMARY_N).map((f) => visible(`${f.path} (${f.size})`)).join(", ");
      if (files.length > FILE_SUMMARY_N) {
        needsFull = true;
        compactFileLines = [`files: ${files.length}, ${total}; first ${FILE_SUMMARY_N}: ${shown}`];
      } else {
        compactFileLines = [`files: ${files.length}, ${total}: ${shown}`];
      }
    }
  } else if (o.facts !== "") {
    const rawLines = o.facts.split("\n").map((l) => visible(l)).filter(Boolean);
    fullFileLines = rawLines;
    compactFileLines = rawLines;
    if (rawLines.length > FILE_SUMMARY_N) {
      needsFull = true;
      compactFileLines = [...rawLines.slice(0, FILE_SUMMARY_N), `… (${rawLines.length - FILE_SUMMARY_N} more)`];
    }
  }

  // Ensure the compact list + coverage fits within COMPACT_LIMIT before fitting the report.
  const buildBase = (mid: string[], withTag: boolean) => [
    head,
    "rho's list:",
    verdict,
    ...mid,
    coverage,
    ...(withTag ? ["(full list above)"] : []),
  ];

  let compactMid = [...coreRiskLines, ...compactFileLines];
  if (buildBase(compactMid, needsFull).join("\n").length > COMPACT_LIMIT) {
    needsFull = true;
    // Drop the verbose file list first, keeping a compact count/size summary if vetFacts exists.
    const briefFiles = o.vetFacts && o.vetFacts.files.length > 0
      ? [`files: ${o.vetFacts.files.length}, ${formatBytes(o.vetFacts.files.reduce((n, f) => n + f.size, 0))}`]
      : [];
    compactMid = [...coreRiskLines, ...briefFiles];
    if (buildBase(compactMid, true).join("\n").length > COMPACT_LIMIT) {
      // If even core lines exceed budget (e.g. giant script list), trim from the low-risk tail (keeping !commands, $ refs, command/URL).
      const essential = [...bangLines, ...refLines, ...cmdUrlLines];
      const optional = [...otherLines, ...scriptLines, ...skippedLines, ...briefFiles];
      compactMid = [...essential];
      for (const line of optional) {
        if (buildBase([...compactMid, line], true).join("\n").length <= COMPACT_LIMIT) compactMid.push(line);
      }
      // Last-resort slice on individual lines if essential lines alone are huge.
      if (buildBase(compactMid, true).join("\n").length > COMPACT_LIMIT) {
        const overhead = buildBase([], true).join("\n").length + 1;
        const roomEach = Math.max(40, Math.floor((COMPACT_LIMIT - overhead) / Math.max(1, compactMid.length)));
        compactMid = compactMid.map((l) => (l.length > roomEach ? `${l.slice(0, roomEach - 1)}…` : l));
      }
    }
  }

  // Fit as much of the vetting report as the remaining budget allows.
  let compactReport = "";
  if (reportRaw !== "") {
    const fullWithReport = [
      head,
      "rho's list:",
      verdict,
      ...compactMid,
      ...reportRaw.split("\n").map((l) => (l === "" ? "" : `  ${l}`)),
      coverage,
      ...(needsFull ? ["(full list above)"] : []),
    ].join("\n");
    if (fullWithReport.length <= COMPACT_LIMIT) {
      compactReport = reportRaw;
    } else {
      needsFull = true;
      const overhead = buildBase(compactMid, true).join("\n").length + 1;
      const room = COMPACT_LIMIT - overhead;
      if (room > 3) {
        let text = reportRaw;
        for (;;) {
          const lines = text.split("\n").length;
          if (text.length + 2 * lines <= room) { compactReport = text; break; }
          const excess = text.length + 2 * lines - room;
          if (text.length <= excess) break;
          text = text.slice(0, text.length - excess);
        }
      }
    }
  }

  const detailLines = [
    head,
    "rho's list:",
    verdict,
    ...compactMid,
    ...(compactReport !== "" ? compactReport.split("\n").map((l) => (l === "" ? "" : `  ${l}`)) : []),
    coverage,
    ...(needsFull ? ["(full list above)"] : []),
  ];
  const detail = detailLines.join("\n");

  if (!needsFull) return { detail };

  const fullLines = [
    head,
    "rho's list:",
    verdict,
    ...coreRiskLines,
    ...fullFileLines,
    ...(reportRaw !== "" ? reportRaw.split("\n").map((l) => (l === "" ? "" : `  ${l}`)) : []),
    coverage,
  ];
  let fullDetail = fullLines.join("\n");
  if (fullDetail.length > FULL_LIMIT) {
    fullDetail = `${fullDetail.slice(0, FULL_LIMIT - 16)}\n…(truncated)`;
  }
  return { detail, fullDetail };
}
