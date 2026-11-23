import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMcp, applySkill, installPromptText, removeMcp } from "../src/install/apply.ts";
import type { Staged } from "../src/install/fetch.ts";
import type { VetReport } from "../src/install/vet.ts";

function stagedOne(name: string): { dir: string; staged: Staged } {
  const dir = mkdtempSync(join(tmpdir(), "rho-apply-"));
  mkdirSync(join(dir, name), { recursive: true });
  writeFileSync(join(dir, name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  return { dir, staged: { dir, skills: [{ name, dir: name }], skipped: [] } };
}

const report: VetReport = { verdict: "has concerns", text: "scripts/extract.sh downloads a binary from example.com at first use", coverage: "read the entry point" };

describe("applySkill", () => {
  test("copies into skills/<name>; an existing name is refused", () => {
    const { dir, staged } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      expect(applySkill({ staged, agentDir })).toEqual({ name: "pdf-tools" });
      expect(existsSync(join(agentDir, "skills", "pdf-tools", "SKILL.md"))).toBe(true);
      expect(applySkill({ staged, agentDir })).toEqual({ error: "A skill named pdf-tools is already installed; remove it first." });
      expect(applySkill({ staged, agentDir, name: "other" })).toEqual({ name: "other" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("applySkill on untrusted input", () => {
  test("a name that is not plain is refused and writes nothing", () => {
    const { dir, staged } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      for (const name of ["../extensions/pwn", "..", ".", "a/b"]) {
        const r = applySkill({ staged: { ...staged, skills: [{ name, dir: "pdf-tools" }] }, agentDir });
        expect(r).toEqual({ error: `The skill's name "${name}" is not a plain name (letters, digits, ".", "_", "-").` });
      }
      expect(applySkill({ staged, agentDir, name: "../x" })).toEqual({ error: `The skill's name "../x" is not a plain name (letters, digits, ".", "_", "-").` });
      expect(readdirSync(agentDir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test(".git is not copied", () => {
    const { dir, staged } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      mkdirSync(join(dir, "pdf-tools", ".git"), { recursive: true });
      writeFileSync(join(dir, "pdf-tools", ".git", "config"), "x");
      mkdirSync(join(dir, "pdf-tools", "sub", ".git"), { recursive: true });
      expect(applySkill({ staged, agentDir })).toEqual({ name: "pdf-tools" });
      expect(existsSync(join(agentDir, "skills", "pdf-tools", "SKILL.md"))).toBe(true);
      expect(existsSync(join(agentDir, "skills", "pdf-tools", ".git"))).toBe(false);
      expect(existsSync(join(agentDir, "skills", "pdf-tools", "sub", ".git"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("applyMcp and removeMcp", () => {
  test("merges into mcp.json keeping other keys and servers; removal drops only the named one", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ otherKey: 1, mcpServers: { docs: { command: ["node", "d.js"] } } }));
      expect(applyMcp({ agentDir, name: "browser", server: { url: "https://b/mcp" } })).toEqual({ name: "browser" });
      const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      expect(doc.otherKey).toBe(1);
      expect(Object.keys(doc.mcpServers).sort()).toEqual(["browser", "docs"]);
      expect(applyMcp({ agentDir, name: "browser", server: {} })).toEqual({ error: "An MCP server named browser is already configured." });
      expect(removeMcp({ agentDir, name: "browser" })).toEqual({ name: "browser" });
      expect(removeMcp({ agentDir, name: "browser" })).toEqual({ error: "No MCP server named browser." });
      expect(JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8")).mcpServers.docs).toBeDefined();
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });

  test("a bad mcp.json is an error, not a clobber", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      writeFileSync(join(agentDir, "mcp.json"), "{nope");
      const a = applyMcp({ agentDir, name: "x", server: {} });
      expect("error" in a && a.error).toContain("not valid JSON");
      const r = removeMcp({ agentDir, name: "x" });
      expect("error" in r && r.error).toContain("not valid JSON");
      expect(readFileSync(join(agentDir, "mcp.json"), "utf8")).toBe("{nope");
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });
});

describe("installPromptText", () => {
  test("the design's shape: head, vetting block, rho's list, and the MCP lines", () => {
    const text = installPromptText({
      kind: "skill", name: "pdf-tools", source: "github.com/acme/skills#pdf-tools", commit: "3f2a91c",
      report, factsLine: "SKILL.md (2 KB), scripts/extract.sh (1 KB)",
    });
    expect(text.split("\n")[0]).toBe('🔍 Install skill "pdf-tools" from github.com/acme/skills#pdf-tools @ 3f2a91c');
    expect(text).toContain("Vetting: has concerns");
    expect(text).toContain("  - scripts/extract.sh downloads a binary");
    expect(text).toContain("rho's list: SKILL.md (2 KB), scripts/extract.sh (1 KB)");

    const mcp = installPromptText({
      kind: "mcp", name: "docs", source: "npm", report: { ...report, verdict: "looks fine", text: "clean" },
      factsLine: "one server", mcp: { command: "npx -y docs@1.0.0", env: ["DOCS_TOKEN"] },
    });
    expect(mcp.split("\n")[0]).toBe('🔍 Install MCP server "docs" from npm @ unversioned');
    expect(mcp).toContain("Command: npx -y docs@1.0.0");
    expect(mcp).toContain("Environment: DOCS_TOKEN");
  });
});
