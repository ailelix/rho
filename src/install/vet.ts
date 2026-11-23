/** The vetting run: rho's own facts about a staged source, and the prompt its subagent gets (plan 4, task 4). */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Staged } from "./fetch.ts";

export interface VetFacts {
  files: { path: string; size: number }[];
  /** Every file that looks executable or is named as a script: extension, shebang, the executable bit, or an ELF/Mach-O magic. */
  scripts: string[];
  /** Servers whose shape is not the usual command/url pair are still named, with what else they set. */
  mcp?: { commands: string[]; urls: string[]; env: string[]; bangCommands: string[]; servers: string[] };
  /** A sha256 over the sorted `path\0size\0sha256(content)` entries: what applySkill re-checks. */
  manifest: string;
}

export type VetVerdict = "looks fine" | "has concerns" | "dangerous";
export interface VetReport { verdict: VetVerdict; text: string; coverage: string }

const SCRIPT_EXT = /\.(sh|bash|zsh|py|js|ts|mjs|cjs|rb|pl|lua|fish)$/;

function walk(dir: string, base = ""): { path: string; size: number }[] {
  const out: { path: string; size: number }[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === ".git") continue;
    const full = join(dir, name);
    const rel = base === "" ? name : `${base}/${name}`;
    const st = lstatSync(full); // a link is never followed (fetch refuses them; this keeps the walk inside staging regardless)
    if (st.isDirectory()) out.push(...walk(full, rel));
    else out.push({ path: rel, size: st.size });
  }
  return out;
}

/**
 * An ELF or Mach-O magic number marks an executable binary. Mach-O comes in four byte orders (32- and
 * 64-bit, each endian) and as a fat archive; the fat magic is also Java's class magic, and both are
 * binaries, so listing either as a script is the safe side.
 */
function isBinary(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  const [a, b, c, d] = [buf[0]!, buf[1]!, buf[2]!, buf[3]!];
  if (a === 0x7f && b === 0x45 && c === 0x4c && d === 0x46) return true; // ELF
  return (a === 0xfe && b === 0xed && c === 0xfa && (d === 0xce || d === 0xcf)) // MH_MAGIC, MH_MAGIC_64
    || (a === 0xce && b === 0xfa && c === 0xed && d === 0xfe) // MH_CIGAM
    || (a === 0xcf && b === 0xfa && c === 0xed && d === 0xfe) // MH_CIGAM_64
    || (a === 0xca && b === 0xfe && c === 0xba && d === 0xbe); // FAT_MAGIC
}

/** A sha256 over the sorted path, size and content of every staged file: any later change shows. */
function manifestOf(dir: string, files: { path: string; size: number }[]): string {
  const entries = files
    .map((f) => `${f.path}\0${f.size}\0${createHash("sha256").update(readFileSync(join(dir, f.path))).digest("hex")}`)
    .sort();
  return createHash("sha256").update(entries.join("\0")).digest("hex");
}

/** rho's own list, computed from the staging: no model, no prompt, no execution. */
export function computeFacts(staged: Staged): VetFacts {
  const files = walk(staged.dir);
  const scripts = files
    .filter((f) => {
      if (SCRIPT_EXT.test(f.path)) return true;
      const buf = readFileSync(join(staged.dir, f.path));
      if (isBinary(buf)) return true;
      if (lstatSync(join(staged.dir, f.path)).mode & 0o111) return true; // the executable bit
      return f.size < 4096 && buf.subarray(0, 2).toString("latin1") === "#!";
    })
    .map((f) => f.path);
  const facts: VetFacts = { files, scripts, manifest: manifestOf(staged.dir, files) };
  const mcp = staged.mcpJson as { mcpServers?: Record<string, unknown> } | undefined;
  if (mcp?.mcpServers) {
    const commands: string[] = [];
    const urls: string[] = [];
    const env: string[] = [];
    const bangCommands: string[] = [];
    const servers: string[] = [];
    for (const [name, raw] of Object.entries(mcp.mcpServers)) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        servers.push(`server ${name}: not a server object`);
        continue;
      }
      const s = raw as { command?: string | string[]; args?: string[]; url?: string; env?: Record<string, unknown> };
      // pi's shape is command plus args; a plugin's .mcp.json may hold an argv array. Show either whole.
      if (s.command !== undefined) {
        const argv = Array.isArray(s.command) ? s.command : [s.command, ...(Array.isArray(s.args) ? s.args : [])];
        commands.push(`${name}: ${argv.join(" ")}`);
      }
      if (s.url !== undefined) urls.push(`${name}: ${s.url}`);
      for (const [k, v] of Object.entries(s.env ?? {})) {
        env.push(`${name}.${k}`);
        if (typeof v === "string" && v.startsWith("!")) bangCommands.push(`${name}.${k} = ${v}`);
      }
      if (s.command === undefined && s.url === undefined) servers.push(`server ${name}: no command or URL`);
      const other = Object.keys(s).filter((k) => k !== "command" && k !== "args" && k !== "url" && k !== "env");
      if (other.length) servers.push(`server ${name} also sets: ${other.join(", ")}`);
    }
    facts.mcp = { commands, urls, env, bangCommands, servers };
  }
  return facts;
}

/** rho's list rendered whole: the files with sizes, the scripts, and each MCP fact. Never cut. */
export function factsText(facts: VetFacts): string {
  return [
    ...facts.files.map((f) => `${f.path} (${f.size})`),
    ...(facts.scripts.length ? [`scripts: ${facts.scripts.join(", ")}`] : []),
    ...(facts.mcp?.commands ?? []).map((c) => `command ${c}`),
    ...(facts.mcp?.urls ?? []).map((u) => `url ${u}`),
    ...(facts.mcp?.env.length ? [`environment: ${facts.mcp.env.join(", ")}`] : []),
    ...(facts.mcp?.bangCommands ?? []).map((b) => `runs at connect: ${b}`),
    ...(facts.mcp?.servers ?? []),
  ].join("\n");
}

/** The prompt the vetting subagent runs on: the task, and the facts it starts from. */
export function vetPrompt(staged: Staged, facts: VetFacts): string {
  const lines = [
    "You are vetting a staged skill install for rho, a personal agent gateway. Read the staged files and report:",
    "1. what the skill or server does;",
    "2. what it reads, writes, runs and contacts;",
    "3. anything suspicious (hidden downloads, obfuscation, commands that run at connect).",
    "Your second-to-last line must be `COVERAGE: <what you read, e.g. the entry point and package.json only>`.\nYour last line must be exactly one of: `VERDICT: looks fine`, `VERDICT: has concerns`, `VERDICT: dangerous`.",
    "",
    `rho's own list of the staged files (size in bytes):`,
    ...(facts.files.length ? facts.files.map((f) => `- ${f.path} (${f.size})`) : ["- (none)"]),
    ...(facts.scripts.length ? ["", "Files that look like scripts:", ...facts.scripts.map((s) => `- ${s}`)] : []),
  ];
  if (facts.mcp) {
    lines.push("", "The MCP servers it would add:");
    lines.push(...facts.mcp.commands.map((c) => `- command ${c}`));
    lines.push(...facts.mcp.urls.map((u) => `- url ${u}`));
    if (facts.mcp.env.length) lines.push(`- environment variables: ${facts.mcp.env.join(", ")}`);
    if (facts.mcp.bangCommands.length) lines.push(...facts.mcp.bangCommands.map((b) => `- runs at connect: ${b}`));
    lines.push(...facts.mcp.servers.map((s) => `- ${s}`));
  }
  lines.push("", `The staging directory: ${staged.dir}`, "Read only inside it.");
  return lines.join("\n");
}

/**
 * The verdict is the report's last `VERDICT:` line; anything unrecognised is `has concerns`, so a
 * rambling reviewer warns rather than waves through. `coverage` is the model's own statement of what
 * it read, cut to one line.
 */
export function parseReport(text: string): VetReport {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  let verdict: VetVerdict = "has concerns";
  for (const l of [...lines].reverse()) {
    const m = /^VERDICT:\s*(.+)$/i.exec(l);
    if (!m) continue;
    const v = m[1]!.toLowerCase();
    if (v === "looks fine") verdict = "looks fine";
    else if (v === "dangerous") verdict = "dangerous";
    else if (v === "has concerns") verdict = "has concerns";
    break;
  }
  const coverage = lines.find((l) => /^COVERAGE:/i.test(l))?.replace(/^COVERAGE:\s*/i, "").slice(0, 120)
    ?? `${lines.length} lines of report`;
  return { verdict, text: text.trim(), coverage };
}
