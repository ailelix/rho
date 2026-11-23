/** Reducing a Claude plugin to what rho installs (plan 4, task 2). */
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { Staged } from "./fetch.ts";

const PLUGIN_ROOT = "${CLAUDE_PLUGIN_ROOT}";

/** Reads the plugin's servers: `.mcp.json` at the plugin root, plus any inline in `.claude-plugin/plugin.json`. */
function pluginMcp(dir: string, installRoot: string): unknown | undefined {
  let servers: Record<string, unknown> | undefined;
  const read = (path: string, pick: (doc: Record<string, unknown>) => Record<string, unknown> | undefined) => {
    if (!existsSync(path)) return;
    try {
      const doc = JSON.parse(readFileSync(path, "utf8").split(PLUGIN_ROOT).join(installRoot)) as Record<string, unknown>;
      const found = pick(doc);
      if (found) servers = { ...(servers ?? {}), ...found };
    } catch { /* a bad file contributes nothing */ }
  };
  read(join(dir, ".mcp.json"), (d) => d.mcpServers as Record<string, unknown> | undefined);
  read(join(dir, ".claude-plugin", "plugin.json"), (d) => d.mcpServers as Record<string, unknown> | undefined);
  return servers === undefined ? undefined : { mcpServers: servers };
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
      for (const skill of staged.skills) {
      const from = skill.dir === "." ? staged.dir : join(staged.dir, skill.dir);
      // Each skill keeps its whole directory: its scripts and references, not just its SKILL.md.
      cpSync(from, join(keep, skill.name), { recursive: true, filter: (src) => basename(src) !== ".git" });
    }
    // One nested skill: the plugin's own resources (a server's ${CLAUDE_PLUGIN_ROOT}/…) ride beside
    // it, at the path the placeholder names; the skipped parts do not.
    if (staged.skills.length === 1 && staged.skills[0]!.dir !== ".") {
      const skip = new Set([".git", ".claude-plugin", "skills", "commands", "agents", "hooks"]);
      for (const entry of readdirSync(staged.dir)) {
        if (skip.has(entry)) continue;
        cpSync(join(staged.dir, entry), join(keep, staged.skills[0]!.name, entry), { recursive: true, filter: (src) => basename(src) !== ".git" });
      }
    }
    rmSync(staged.dir, { recursive: true, force: true });
    mkdirSync(staged.dir, { recursive: true });
    cpSync(keep, staged.dir, { recursive: true });
  } finally {
    rmSync(keep, { recursive: true, force: true });
  }
  // Each skill keeps its own directory in the reduced staging.
  const skills = staged.skills.map((s) => ({ name: s.name, dir: s.name }));
  return { ...staged, skills, ...(mcpJson !== undefined ? { mcpJson } : {}), skipped };
}
