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

/** A server name: a key in `mcp.json`, a word in prompts and listings. At most 64 characters, so a prompt stays bounded. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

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
  if (!MCP_NAME.test(name)) return `The MCP server name "${name}" may use only letters, digits, "_" and "-", at most 64 of them.`;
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

/** The compact detail grows past this only by rho's own bounded list; the report and the optional lines stop here. */
const COMPACT_LIMIT = 1650;
const FULL_LIMIT = 256 * 1024;
const FILE_SUMMARY_N = 20;

/**
 * The budgets that bound the compact detail by construction. Worst case: head (64 + 200 + 60 + 35) + "rho's list:"
 * + verdict 120 + the five essential categories (250 + 250 + 280 + 200 + 150) + coverage 120 + the tag, with their
 * line breaks, stays under 1800 characters for any input (asserted over worst cases in the tests).
 */
const NAME_MAX = 64;
const SOURCE_MAX = 200;
const COMMIT_MAX = 60;
const VERDICT_MAX = 120;
const COVERAGE_MAX = 120;
const LINE_MAX = 100;
const COMMAND_LINE_MAX = 200;
const OPTIONAL_LINE_MAX = 160;
const BUDGET = { bang: 250, ref: 250, command: 280, env: 200, scripts: 150 } as const;

function formatBytes(n: number): string {
  return n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;
}

/**
 * A text's length as the Discord prompt will hold it, at worst: its fence escaping gives a backtick followed by
 * another a zero-width space, so every backtick counts as two. Every bound of the compact detail is on this measure.
 */
export const promptLength = (s: string): number => s.length + (s.match(/`/g)?.length ?? 0);

/** `s` cut to at most `n` UTF-16 units without splitting a surrogate pair. */
function headRaw(s: string, n: number): string {
  const t = s.slice(0, Math.max(0, n));
  return /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t;
}
/** `s` cut to at most `n` by `promptLength`, without splitting a surrogate pair. */
function head(s: string, n: number): string {
  let w = 0;
  let i = 0;
  for (; i < s.length; i++) {
    const cw = s[i] === "`" ? 2 : 1;
    if (w + cw > n) break;
    w += cw;
  }
  return headRaw(s, i);
}
/** At most `max` characters (by `promptLength`), ending in `…` when cut. */
const cut = (s: string, max: number): string => (promptLength(s) <= max ? s : `${head(s, max - 1)}…`);
/** At most `max` characters (by `promptLength`), cut in the middle so a flag at the end (`(runs at every connect)`) stays. */
function cutMiddle(s: string, max: number): string {
  if (promptLength(s) <= max) return s;
  let tail = s.slice(-25);
  if (/^[\uDC00-\uDFFF]/.test(tail)) tail = tail.slice(1);
  if (max - 1 - promptLength(tail) < 0) return cut(s, max);
  return `${head(s, max - 1 - promptLength(tail))}…${tail}`;
}

/**
 * One category of essential lines within `budget` characters (each line counted with its line break): all of it when
 * it fits, else the first entries that fit, then `+ N more <label> (full list above)`. `keepFirst` always keeps the first.
 */
function fitCategory(whole: string[], budget: number, label: string, o: { keepFirst?: boolean; firstMax?: number } = {}): { lines: string[]; cut: boolean } {
  const total = whole.reduce((n, l) => n + promptLength(l) + 1, 0);
  if (total <= budget) return { lines: whole, cut: false };
  // Over budget: every entry is cut to LINE_MAX (the first to `firstMax`), and the first that fit are shown.
  const keepFirst = o.keepFirst ?? false;
  const lines = whole.map((l, i) => cutMiddle(l, i === 0 && o.firstMax !== undefined ? o.firstMax : LINE_MAX));
  const more = (n: number) => `+ ${n} more ${label} (full list above)`;
  const out: string[] = [];
  let used = 0;
  for (const l of lines) {
    const rest = lines.length - out.length - 1;
    if (!(keepFirst && out.length === 0) && used + promptLength(l) + 1 + more(rest).length + 1 > budget) break;
    out.push(l);
    used += promptLength(l) + 1;
  }
  // Every entry shown, one of them shortened: no `+ 0 more` line.
  return { lines: out.length < lines.length ? [...out, more(lines.length - out.length)] : out, cut: true };
}

/**
 * The install prompt's layout (D1):
 * 1. header line (`🔍 Install …`), its name, source/path and commit cut to fixed lengths;
 * 2. `rho's list:` in risk order: `Vetting:` verdict, the `!command`s, the `$`/`${…}` references, the command/URL,
 *    the env entries and `scripts:`, each category within its own budget (an overflow becomes `+ N more …`), then
 *    while room is left the other entries, `skipped:` and a file summary of at most 20 files;
 * 3. the model's report, cut to fit within 1650 characters;
 * 4. `Coverage:`;
 * 5. `(full list above)` when `fullDetail` is set.
 * The compact detail is at most 1800 characters for any input. Every untrusted string passes through `visible()`.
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
  let needsFull = false;
  const kindWord = o.kind === "skill" ? "skill" : "MCP server";
  const fullFrom = `${visible(o.source)}${o.path !== undefined ? `#${visible(o.path)}` : ""}`;
  const fullAt = o.commit !== undefined ? ` @ ${visible(o.commit)}` : " @ unversioned";
  const fullHead = `🔍 Install ${kindWord} "${visible(o.name)}" from ${fullFrom}${fullAt}`;
  const shortAt = o.commit !== undefined ? ` @ ${cut(visible(o.commit), COMMIT_MAX)}` : " @ unversioned";
  const headLine = `🔍 Install ${kindWord} "${cut(visible(o.name), NAME_MAX)}" from ${cut(fullFrom, SOURCE_MAX)}${shortAt}`;
  if (headLine !== fullHead) needsFull = true;

  const fullVerdict = visible(o.verdictLine ?? (o.report.verdict === "dangerous" ? "Vetting: ⚠️ dangerous" : `Vetting: ${o.report.verdict}`));
  const verdict = cut(fullVerdict, VERDICT_MAX);
  const fullCoverage = visible(`Coverage: ${o.report.coverage}`);
  const coverage = cut(fullCoverage, COVERAGE_MAX);
  if (verdict !== fullVerdict || coverage !== fullCoverage) needsFull = true;
  const reportRaw = visible(o.report.text.replace(/\r\n?/g, "\n"), true).trim();

  // Risk-ordered lines: !commands first, then $ refs, then command/URL, then env entries, scripts, the rest.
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
  const mainLines = [
    ...(o.mcp?.command !== undefined ? [visible(`Command: ${o.mcp.command}`)] : []),
    ...(o.mcp?.url !== undefined ? [visible(`URL: ${o.mcp.url}`)] : []),
  ];
  const factCmdLines = [
    ...(vfMcp?.commands ?? []).map((c) => visible(`command ${c}`)),
    ...(vfMcp?.urls ?? []).map((u) => visible(`url ${u}`)),
  ];
  const envLines = [
    ...mcpEnv.filter((e) => !isBang(e) && !isRef(e)).map((e) => visible(`Environment: ${e}`)),
    ...(vfMcp?.envEntries ?? []).filter((e) => !isBang(e) && !isRef(e)).map((e) => visible(`environment: ${e}`)),
  ];
  const otherLines = [
    ...mcpHeaders.filter((h) => !isBang(h) && !isRef(h)).map((h) => visible(`Header: ${h}`)),
    ...(vfMcp?.headerEntries ?? []).filter((h) => !isBang(h) && !isRef(h)).map((h) => visible(`header: ${h}`)),
    ...(o.mcp?.notes ?? []).map((n) => visible(n)),
    ...(vfMcp?.servers ?? []).map((s) => visible(s)),
  ];
  const scripts = o.vetFacts?.scripts ?? [];
  const scriptLines = scripts.length ? [visible(`scripts: ${scripts.join(", ")}`)] : [];
  const skippedLines = o.skipped?.length ? [visible(`skipped: ${o.skipped.join(", ")}`)] : [];

  // The essential categories, each within its budget: what no input can push out of the prompt.
  const lineCut = (ls: string[], max: number) => ls.map((l) => cutMiddle(l, max));
  const scriptsCompact = (): { lines: string[]; cut: boolean } => {
    const full = scriptLines[0];
    if (full === undefined || promptLength(full) + 1 <= BUDGET.scripts) return { lines: scriptLines, cut: false };
    const names = scripts.map((n) => cut(visible(n), 40));
    let shown = 0;
    const line = (k: number) => `scripts: ${names.slice(0, k).join(", ")}${k > 0 ? " " : ""}+ ${scripts.length - k} more scripts (full list above)`;
    while (shown < names.length && promptLength(line(shown + 1)) + 1 <= BUDGET.scripts) shown++;
    return { lines: [line(shown)], cut: true };
  };
  const cats = [
    fitCategory(bangLines, BUDGET.bang, "!commands"),
    fitCategory(refLines, BUDGET.ref, "$ references"),
    fitCategory([...mainLines, ...factCmdLines], BUDGET.command, "commands", mainLines.length > 0 ? { keepFirst: true, firstMax: COMMAND_LINE_MAX } : {}),
    fitCategory(envLines, BUDGET.env, "env entries"),
    scriptsCompact(),
  ];
  const essential = cats.flatMap((c) => c.lines);
  if (cats.some((c) => c.cut)) needsFull = true;
  const wasCut = (full: string[], shown: string[]) => full.some((l, i) => shown[i] !== l);

  // File summary (when vetFacts is given) or raw facts lines (when caller only passed `facts`).
  let fileLines: string[] = [];
  let briefFiles: string[] = [];
  let fullFileLines: string[] = [];
  if (o.vetFacts) {
    const files = o.vetFacts.files;
    fullFileLines = files.map((f) => visible(`${f.path} (${f.size})`));
    if (files.length > 0) {
      const total = formatBytes(files.reduce((n, f) => n + f.size, 0));
      const shown = files.slice(0, FILE_SUMMARY_N).map((f) => visible(`${f.path} (${f.size})`)).join(", ");
      if (files.length > FILE_SUMMARY_N) needsFull = true;
      fileLines = [files.length > FILE_SUMMARY_N ? `files: ${files.length}, ${total}; first ${FILE_SUMMARY_N}: ${shown}` : `files: ${files.length}, ${total}: ${shown}`];
      briefFiles = [`files: ${files.length}, ${total}`];
    }
  } else if (o.facts !== "") {
    fullFileLines = o.facts.split("\n").map((l) => visible(l)).filter(Boolean);
    fileLines = fullFileLines.slice(0, FILE_SUMMARY_N);
    if (fullFileLines.length > FILE_SUMMARY_N) {
      needsFull = true;
      fileLines.push(`… (${fullFileLines.length - FILE_SUMMARY_N} more)`);
    }
  }

  const TAG = "(full list above)";
  const size = (mid: string[], report: string[] = []) => promptLength([headLine, "rho's list:", verdict, ...mid, ...report, coverage, TAG].join("\n"));

  // The optional lines join while the compact detail stays within COMPACT_LIMIT; the whole file list first, else its count.
  const mid = [...essential];
  const optional = [...lineCut(otherLines, OPTIONAL_LINE_MAX), ...lineCut(skippedLines, OPTIONAL_LINE_MAX)];
  if (wasCut([...otherLines, ...skippedLines], optional)) needsFull = true;
  for (const line of optional) {
    if (size([...mid, line]) <= COMPACT_LIMIT) mid.push(line);
    else needsFull = true;
  }
  if (fileLines.length > 0) {
    if (size([...mid, ...fileLines]) <= COMPACT_LIMIT) mid.push(...fileLines);
    else {
      needsFull = true;
      if (briefFiles.length > 0 && size([...mid, ...briefFiles]) <= COMPACT_LIMIT) mid.push(...briefFiles);
    }
  }

  // Fit as much of the vetting report as the remaining budget allows.
  const indent = (text: string) => text.split("\n").map((l) => (l === "" ? "" : `  ${l}`));
  let compactReport: string[] = [];
  if (reportRaw !== "") {
    const whole = indent(reportRaw);
    if (size(mid, whole) <= COMPACT_LIMIT) compactReport = whole;
    else {
      needsFull = true;
      let room = COMPACT_LIMIT - size(mid) - 1;
      for (const l of whole) {
        if (room <= 1) break;
        const piece = promptLength(l) + 1 <= room ? l : head(l, room - 1);
        compactReport.push(piece);
        room -= promptLength(piece) + 1;
        if (piece !== l) break;
      }
      while (compactReport.length > 0 && compactReport.at(-1)!.trim() === "") compactReport.pop();
    }
  }

  const detail = [headLine, "rho's list:", verdict, ...mid, ...compactReport, coverage, ...(needsFull ? [TAG] : [])].join("\n");
  if (!needsFull) return { detail };

  const fullLines = [
    fullHead,
    "rho's list:",
    fullVerdict,
    ...bangLines, ...refLines, ...mainLines, ...factCmdLines, ...envLines, ...scriptLines, ...otherLines, ...skippedLines,
    ...fullFileLines,
    ...(reportRaw !== "" ? indent(reportRaw) : []),
    fullCoverage,
  ];
  let fullDetail = fullLines.join("\n");
  if (fullDetail.length > FULL_LIMIT) {
    fullDetail = `${headRaw(fullDetail, FULL_LIMIT - 16)}\n…(truncated)`;
  }
  return { detail, fullDetail };
}
