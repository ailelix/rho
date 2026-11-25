/** What is installed: the agent dir's skills and MCP servers (plan 4, task 1). */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { unwrapMcpCommand } from "../mcp-exec.ts";

export function installedSkills(agentDir: string): { name: string; dir: string }[] {
  const root = join(agentDir, "skills");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => existsSync(join(root, n, "SKILL.md")))
    .sort()
    .map((name) => ({ name, dir: join(root, name) }));
}

export interface InstalledMcp { name: string; command?: string; url?: string; trusted: boolean }

export function installedMcp(agentDir: string, trusted: readonly string[]): InstalledMcp[] {
  const file = join(agentDir, "mcp.json");
  if (!existsSync(file)) return [];
  let doc: { mcpServers?: Record<string, { command?: string[] | string; args?: string[]; url?: string }> };
  try {
    doc = JSON.parse(readFileSync(file, "utf8")) as typeof doc;
  } catch {
    return [];
  }
  const servers = doc.mcpServers ?? {};
  return Object.keys(servers)
    .sort()
    .map((name) => {
      const s = servers[name]!;
      const command = Array.isArray(s.command)
        ? unwrapMcpCommand(String(s.command[0] ?? ""), s.command.slice(1).map(String))
        : s.command !== undefined
          ? unwrapMcpCommand(s.command, s.args)
          : undefined;
      return { name, ...(command !== undefined ? { command } : {}), ...(s.url !== undefined ? { url: s.url } : {}), trusted: trusted.includes(name) };
    });
}
