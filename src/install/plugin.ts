/** Reducing a Claude plugin to what rho installs (plan 4, task 2). */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Staged } from "./fetch.ts";

const PLUGIN_ROOT = "${CLAUDE_PLUGIN_ROOT}";

/** Reads a staged plugin's `.mcp.json`, with the plugin-root placeholder rewritten to the install path. */
function pluginMcp(dir: string, installRoot: string): unknown | undefined {
  const file = join(dir, ".claude-plugin", ".mcp.json");
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, "utf8").split(PLUGIN_ROOT).join(installRoot));
  } catch {
    return undefined;
  }
}

/** What a plugin holds beside skills and its mcp.json, so the owner can be told what was dropped. */
function skippedOf(dir: string): string[] {
  const skipped: string[] = [];
  for (const name of ["commands", "agents", "hooks"]) {
    if (existsSync(join(dir, name))) skipped.push(name);
  }
  if (existsSync(join(dir, ".claude-plugin"))) {
    for (const f of readdirSync(join(dir, ".claude-plugin"))) {
      if (f.endsWith(".json") && f !== ".mcp.json" && f !== "plugin.json") skipped.push(`.claude-plugin/${f}`);
    }
  }
  return skipped;
}

/**
 * A staged source with a .claude-plugin directory is a Claude plugin: rho keeps its skill
 * directories (each with a SKILL.md) and its .mcp.json (with the plugin-root placeholder
 * pointing at the eventual install path), and drops everything else — commands, agents and
 * hooks — naming what was skipped. The reduction rewrites the staging in place; a source
 * without that directory is returned as it is.
 */
export function reducePlugin(o: { staged: Staged; installRoot: string }): Staged {
  const { staged } = o;
  if (!existsSync(join(staged.dir, ".claude-plugin"))) return staged;

  const mcpJson = pluginMcp(staged.dir, o.installRoot);
  const skipped = skippedOf(staged.dir);
  // Outside the staging: the rewrite deletes staged.dir, and keep must survive it.
  const keep = `${staged.dir}~keep`;
  try {
    mkdirSync(keep, { recursive: true });
    const single = staged.skills.length === 1;
    for (const skill of staged.skills) {
      const from = skill.dir === "." ? staged.dir : join(staged.dir, skill.dir);
      // One skill lands at the staging root (dir "."); several keep a directory each.
      const to = single ? join(keep, "SKILL.md") : join(keep, skill.name, "SKILL.md");
      cpSync(join(from, "SKILL.md"), to, { recursive: true });
    }
    rmSync(staged.dir, { recursive: true, force: true });
    mkdirSync(staged.dir, { recursive: true });
    cpSync(keep, staged.dir, { recursive: true });
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
  // One skill at the root reads as the picked one; several keep their directories.
  const skills = staged.skills.map((s) => ({ name: s.name, dir: staged.skills.length === 1 ? "." : s.name }));
  return { ...staged, skills, ...(mcpJson !== undefined ? { mcpJson } : {}), skipped };
}
