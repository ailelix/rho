/** The vetting run: rho's own facts about a staged source, and the prompt its subagent gets (plan 4, task 4). */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Staged } from "./fetch.ts";

export interface VetFacts {
  files: { path: string; size: number }[];
  /** Every file that looks executable or is named as a script, by extension or shebang. */
  scripts: string[];
  mcp?: { commands: string[]; urls: string[]; env: string[]; bangCommands: string[] };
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

/** rho's own list, computed from the staging: no model, no prompt, no execution. */
export function computeFacts(staged: Staged): VetFacts {
  const files = walk(staged.dir);
  const scripts = files
    .filter((f) => SCRIPT_EXT.test(f.path) || (f.size < 4096 && readFileSync(join(staged.dir, f.path), "utf8").startsWith("#!")))
    .map((f) => f.path);
  const facts: VetFacts = { files, scripts };
  const mcp = staged.mcpJson as { mcpServers?: Record<string, { command?: string[] | string; url?: string; env?: Record<string, string> }> } | undefined;
  if (mcp?.mcpServers) {
    const commands: string[] = [];
    const urls: string[] = [];
    const env: string[] = [];
    const bangCommands: string[] = [];
    for (const [name, s] of Object.entries(mcp.mcpServers)) {
      if (s.command !== undefined) commands.push(`${name}: ${Array.isArray(s.command) ? s.command.join(" ") : s.command}`);
      if (s.url !== undefined) urls.push(`${name}: ${s.url}`);
      for (const [k, v] of Object.entries(s.env ?? {})) {
        env.push(`${name}.${k}`);
        if (typeof v === "string" && v.startsWith("!")) bangCommands.push(`${name}.${k} = ${v}`);
      }
    }
    facts.mcp = { commands, urls, env, bangCommands };
  }
  return facts;
}

/** The prompt the vetting subagent runs on: the task, and the facts it starts from. */
export function vetPrompt(staged: Staged, facts: VetFacts): string {
  const lines = [
    "You are vetting a staged skill install for rho, a personal agent gateway. Read the staged files and report:",
    "1. what the skill or server does;",
    "2. what it reads, writes, runs and contacts;",
    "3. anything suspicious (hidden downloads, obfuscation, commands that run at connect).",
    "Your last line must be exactly one of: `VERDICT: looks fine`, `VERDICT: has concerns`, `VERDICT: dangerous`.",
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
  const coverage = lines.find((l) => /^(coverage|read)\b/i.test(l))?.replace(/^(coverage|read):\s*/i, "").slice(0, 120)
    ?? `${lines.length} lines of report`;
  return { verdict, text: text.trim(), coverage };
}
