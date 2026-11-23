import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reducePlugin } from "../src/install/plugin.ts";
import { fetchToStaging } from "../src/install/fetch.ts";
import type { Staged } from "../src/install/fetch.ts";

const skill = (name: string) => `---\nname: ${name}\n---\n# ${name}\n`;

/** A staged plugin: skills/, .claude-plugin/.mcp.json, and the parts rho skips. */
function pluginDir(): { dir: string; staged: Staged } {
  const dir = mkdtempSync(join(tmpdir(), "rho-plugin-"));
  mkdirSync(join(dir, "skills", "pdf-tools"), { recursive: true });
  writeFileSync(join(dir, "skills", "pdf-tools", "SKILL.md"), skill("pdf-tools"));
  writeFileSync(join(dir, ".mcp.json"), JSON.stringify({
    mcpServers: { docs: { command: ["node", "${CLAUDE_PLUGIN_ROOT}/docs.js"] } },
  }));
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  mkdirSync(join(dir, "commands"), { recursive: true });
  writeFileSync(join(dir, "commands", "x.md"), "# x");
  mkdirSync(join(dir, "hooks"), { recursive: true });
  return { dir, staged: { dir, skills: [{ name: "pdf-tools", dir: join("skills", "pdf-tools") }], skipped: [] } };
}

describe("reducePlugin", () => {
  test("keeps the skills and the mcp.json, rewrites the plugin root, names what was skipped", () => {
    const { dir, staged } = pluginDir();
    try {
      const out = reducePlugin({ staged, installRoot: "/agent/skills/pdf-tools" });
      // The skill survives, at the staging root (one skill).
      expect(out.skills).toEqual([{ name: "pdf-tools", dir: "pdf-tools" }]);
      expect(readFileSync(join(out.dir, "pdf-tools", "SKILL.md"), "utf8")).toContain("pdf-tools");
      // The mcp.json came along, its plugin root rewritten to the eventual install path.
      expect(out.mcpJson).toEqual({ mcpServers: { docs: { command: ["node", "/agent/skills/pdf-tools/docs.js"] } } });
      // What rho dropped is named.
      expect(out.skipped).toEqual(["commands", "hooks"]);
      // The staging no longer holds the dropped parts.
      expect(existsSync(join(out.dir, "commands"))).toBe(false);
      expect(existsSync(join(out.dir, ".claude-plugin"))).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("a staged source without .claude-plugin is returned untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-plugin-"));
    try {
      mkdirSync(join(dir, "pdf-tools"), { recursive: true });
      writeFileSync(join(dir, "pdf-tools", "SKILL.md"), skill("pdf-tools"));
      const staged: Staged = { dir, skills: [{ name: "pdf-tools", dir: "pdf-tools" }], skipped: [] };
      expect(reducePlugin({ staged, installRoot: "/x" })).toBe(staged);
      expect(existsSync(join(dir, "pdf-tools", "SKILL.md"))).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("several skills keep their directories; a plugin with no mcp.json has none", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-plugin-"));
    try {
      for (const n of ["a", "b"]) {
        mkdirSync(join(dir, "skills", n), { recursive: true });
        writeFileSync(join(dir, "skills", n, "SKILL.md"), skill(n));
      }
      mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
      writeFileSync(join(dir, ".claude-plugin", "plugin.json"), "{}");
      const staged: Staged = { dir, skills: [{ name: "a", dir: join("skills", "a") }, { name: "b", dir: join("skills", "b") }], skipped: [] };
      const out = reducePlugin({ staged, installRoot: "/x" });
      expect(out.skills).toEqual([{ name: "a", dir: "a" }, { name: "b", dir: "b" }]);
      expect(out.mcpJson).toBeUndefined();
      expect(out.skipped).toEqual([]); // plugin.json itself is not "skipped"
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("reducePlugin failures", () => {
  test("a reduction that throws leaves no ~keep sibling behind", () => {
    const { dir, staged } = pluginDir();
    try {
      rmSync(join(dir, "skills", "pdf-tools"), { recursive: true, force: true });
      expect(() => reducePlugin({ staged, installRoot: "/agent/skills/pdf-tools" })).toThrow();
      expect(existsSync(`${dir}~keep`)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(`${dir}~keep`, { recursive: true, force: true });
    }
  });
});

describe("plugins through a real fetch (T9)", () => {
  const skill = (name: string) => `---\nname: ${name}\n---\n# ${name}\n`;

  /** A plugin on disk: skills/<n>/SKILL.md with scripts, .mcp.json at the root, parts to skip. */
  function pluginOnDisk(): string {
    const dir = mkdtempSync(join(tmpdir(), "rho-plugin9-"));
    mkdirSync(join(dir, "skills", "pdf-tools", "scripts"), { recursive: true });
    writeFileSync(join(dir, "skills", "pdf-tools", "SKILL.md"), skill("pdf-tools"));
    writeFileSync(join(dir, "skills", "pdf-tools", "scripts", "extract.sh"), "#!/bin/sh\necho hi\n");
    writeFileSync(join(dir, ".mcp.json"), JSON.stringify({
      mcpServers: { docs: { command: ["node", "${CLAUDE_PLUGIN_ROOT}/docs.js"] } },
    }));
    mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
    writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ mcpServers: { extra: { command: ["node", "e.js"] } } }));
    mkdirSync(join(dir, "commands"), { recursive: true });
    return dir;
  }

  test("a plugin with skills/<n>/SKILL.md installs the skill with its scripts; its mcp.json servers are read and merged", async () => {
    const src = pluginOnDisk();
    const dataDir = mkdtempSync(join(tmpdir(), "rho-data-"));
    try {
      const fetched = await fetchToStaging({ source: { kind: "local", path: src }, dataDir, id: "p1" });
      const staged = reducePlugin({ staged: fetched, installRoot: "/agent/skills/pdf-tools" });
      expect(staged.skills.map((s) => s.name)).toContain("pdf-tools");
      // The skill's whole directory came along: its scripts.
      expect(staged.skills.find((s) => s.name === "pdf-tools")!.dir).not.toBe(".");
      // Both mcp.json sources are read: the root file and plugin.json's inline servers.
      const mcp = staged.mcpJson as { mcpServers: Record<string, { command: string[] }> };
      expect(mcp.mcpServers.docs).toBeDefined();
      expect(mcp.mcpServers.docs.command).toContain("/agent/skills/pdf-tools/docs.js");
      expect(mcp.mcpServers.extra).toBeDefined();
      // The skipped parts are named.
      expect(staged.skipped).toContain("commands");
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test("a single-file local source (one SKILL.md) stages as one skill", async () => {
    const file = mkdtempSync(join(tmpdir(), "rho-single-"));
    try {
      writeFileSync(join(file, "SKILL.md"), skill("solo"));
      const dataDir = mkdtempSync(join(tmpdir(), "rho-data-"));
      try {
        const staged = await fetchToStaging({ source: { kind: "local", path: join(file, "SKILL.md") }, dataDir, id: "p2" });
        expect(staged.skills).toEqual([{ name: "solo", dir: "solo" }]);
      } finally { rmSync(dataDir, { recursive: true, force: true }); }
    } finally { rmSync(file, { recursive: true, force: true }); }
  });
});
