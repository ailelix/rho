/** Writing an approved install into the agent dir (plan 4, task 5). */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { inside, notPlainName, plainName } from "./source.ts";
import type { Staged } from "./fetch.ts";
import type { VetReport } from "./vet.ts";

/** Copies the staged skill into `<agentDir>/skills/<name>`; a name that exists is refused. */
export function applySkill(o: { staged: Staged; agentDir: string; name?: string }): { name: string } | { error: string } {
  const skill = o.staged.skills[0]!;
  const name = o.name ?? skill.name;
  // The name is a path under skills/: only a plain one is written (fetch checked it; this is the last door).
  if (!plainName(name)) return { error: notPlainName(name) };
  const skills = join(o.agentDir, "skills");
  const dest = join(skills, name);
  const from = skill.dir === "." ? o.staged.dir : join(o.staged.dir, skill.dir);
  if (!inside(skills, dest) || dest === skills || !inside(o.staged.dir, from)) return { error: notPlainName(name) };
  if (existsSync(dest)) return { error: `A skill named ${name} is already installed; remove it first.` };
  mkdirSync(dest, { recursive: true });
  // Links were refused at fetch; .git is never installed.
  cpSync(from, dest, { recursive: true, dereference: false, filter: (src) => basename(src) !== ".git" });
  return { name };
}

/** Merges a server into `mcp.json`, keeping its other keys and servers; a name that exists is refused. */
export function applyMcp(o: { agentDir: string; name: string; server: Record<string, unknown> }): { name: string } | { error: string } {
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
  servers[o.name] = o.server;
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
 * The install prompt's text, as the design sketches it: the head line, the vetting block, rho's own
 * list, and for an MCP server its command or URL and environment names. The buttons (`Install` /
 * `Don't install`) are the platform's, as any approval prompt's are.
 */
export function installPromptText(o: { kind: "skill" | "mcp"; name: string; source: string; commit?: string; report: VetReport; factsLine: string; mcp?: { command?: string; url?: string; env: string[] } }): string {
  const at = o.commit !== undefined ? ` @ ${o.commit}` : " @ unversioned";
  const lines = [
    `🔍 Install ${o.kind === "skill" ? "skill" : "MCP server"} "${o.name}" from ${o.source}${at}`,
    `Vetting: ${o.report.verdict}`,
    ...o.report.text.split("\n").slice(0, 8).map((l) => `  - ${l}`),
    `rho's list: ${o.factsLine}`,
  ];
  if (o.mcp) {
    if (o.mcp.command !== undefined) lines.push(`Command: ${o.mcp.command}`);
    if (o.mcp.url !== undefined) lines.push(`URL: ${o.mcp.url}`);
    if (o.mcp.env.length) lines.push(`Environment: ${o.mcp.env.join(", ")}`);
  }
  return lines.join("\n");
}
