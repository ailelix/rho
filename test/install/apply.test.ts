import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMcp, applySkill, escapeEnvValue, removeMcp, removeSkill, writeJsonAtomic } from "../../src/install/apply.ts";

function stagedOne(name: string): { stagingDir: string; stagedPath: string } {
  const stagingDir = mkdtempSync(join(tmpdir(), "rho-apply-"));
  mkdirSync(join(stagingDir, "1", name), { recursive: true });
  writeFileSync(join(stagingDir, "1", name, "SKILL.md"), `---\nname: ${name}\n---\n`);
  return { stagingDir, stagedPath: join("1", name) };
}

describe("applySkill and removeSkill", () => {
  test("copies staged skill into skills/<name>; duplicates refused; removeSkill deletes cleanly", () => {
    const { stagingDir, stagedPath } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      expect(applySkill({ stagingDir, stagedPath, agentDir, name: "pdf-tools" })).toEqual({ name: "pdf-tools" });
      expect(existsSync(join(agentDir, "skills", "pdf-tools", "SKILL.md"))).toBe(true);
      expect(applySkill({ stagingDir, stagedPath, agentDir, name: "pdf-tools" }))
        .toEqual({ error: "A skill named pdf-tools is already installed; remove it first." });
      expect(removeSkill({ agentDir, name: "pdf-tools" })).toEqual({ name: "pdf-tools" });
      expect(existsSync(join(agentDir, "skills", "pdf-tools"))).toBe(false);
      expect(removeSkill({ agentDir, name: "pdf-tools" })).toEqual({ error: "No skill named pdf-tools." });
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  test("refuses unsafe skill names, symlinks, and escaping stagedPath, and strips .git", () => {
    const { stagingDir, stagedPath } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      for (const name of ["../extensions/pwn", "..", ".", "a/b"]) {
        expect("error" in applySkill({ stagingDir, stagedPath, agentDir, name })).toBe(true);
      }
      expect("error" in applySkill({ stagingDir, stagedPath: "../outside", agentDir, name: "ok" })).toBe(true);
      expect(readdirSync(agentDir)).toEqual([]);

      // .git skipped cleanly
      mkdirSync(join(stagingDir, stagedPath, ".git"), { recursive: true });
      writeFileSync(join(stagingDir, stagedPath, ".git", "config"), "x");
      expect(applySkill({ stagingDir, stagedPath, agentDir, name: "pdf-tools" })).toEqual({ name: "pdf-tools" });
      expect(existsSync(join(agentDir, "skills", "pdf-tools", ".git"))).toBe(false);

      // Symlink left in staging is refused at apply time
      const sym = join(stagingDir, "sym");
      mkdirSync(sym, { recursive: true });
      writeFileSync(join(sym, "SKILL.md"), "---\nname: sym\n---\n");
      symlinkSync("/etc/passwd", join(sym, "leak"));
      expect("error" in applySkill({ stagingDir, stagedPath: "sym", agentDir, name: "sym" })).toBe(true);
    } finally {
      rmSync(stagingDir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

describe("applyMcp and removeMcp", () => {
  test("writes clean stdio/HTTP mcp.json entries without mcp-exec wrapping and keeps existing keys", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      writeFileSync(join(agentDir, "mcp.json"), JSON.stringify({ otherKey: 1, mcpServers: { docs: { command: "node", args: ["d.js"] } } }));
      expect(applyMcp({
        agentDir, name: "fs",
        server: { command: "npx", args: ["-y", "fs@1.0.0"], env: { KEY: "${KEY}", LITERAL: "$100" } },
      })).toEqual({ name: "fs" });
      expect(applyMcp({ agentDir, name: "browser", server: { url: "https://b/mcp" } })).toEqual({ name: "browser" });

      const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      expect(doc.otherKey).toBe(1);
      expect(doc.mcpServers.fs).toEqual({
        command: "npx",
        args: ["-y", "fs@1.0.0"],
        env: { KEY: "${KEY}", LITERAL: "$$100" },
      });
      expect(doc.mcpServers.browser).toEqual({ url: "https://b/mcp" });
      expect(applyMcp({ agentDir, name: "browser", server: {} })).toEqual({ error: "An MCP server named browser is already configured." });
      expect(applyMcp({ agentDir, name: "docs_v2", server: { url: "https://x/mcp" } })).toEqual({ name: "docs_v2" });
      expect(applyMcp({ agentDir, name: "docs-v2", server: { url: "https://y/mcp" } })).toEqual({
        error: 'An MCP server conflicting with "docs-v2" (docs_v2) is already configured.',
      });
      // HTTP Bearer ${TOKEN} preserves ${TOKEN} when TOKEN is authorized while escaping literal $100
      expect(applyMcp({
        agentDir, name: "authsrv",
        server: { url: "https://auth/mcp", headers: { Authorization: "Bearer ${TOKEN}", "X-Price": "$100" } },
        secretNames: ["TOKEN"],
      })).toEqual({ name: "authsrv" });
      const withAuth = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      expect(withAuth.mcpServers.authsrv.headers).toEqual({ Authorization: "Bearer ${TOKEN}", "X-Price": "$$100" });

      // Dangling symlink at skills/<name> is detected cleanly instead of EEXIST
      const { stagingDir, stagedPath } = stagedOne("dangling");
      try {
        mkdirSync(join(agentDir, "skills"), { recursive: true });
        symlinkSync("/nonexistent/target", join(agentDir, "skills", "dangling"));
        expect(applySkill({ stagingDir, stagedPath, agentDir, name: "dangling" })).toEqual({
          error: "A skill named dangling is already installed; remove it first.",
        });
      } finally { rmSync(stagingDir, { recursive: true, force: true }); }

      expect(removeMcp({ agentDir, name: "browser" })).toEqual({ name: "browser" });
      expect(removeMcp({ agentDir, name: "browser" })).toEqual({ error: "No MCP server named browser." });
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });

  test("bad mcp.json refuses safely; escapeEnvValue doubles $", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      writeFileSync(join(agentDir, "mcp.json"), "{nope");
      expect("error" in applyMcp({ agentDir, name: "x", server: {} })).toBe(true);
      expect("error" in removeMcp({ agentDir, name: "x" })).toBe(true);
      expect(escapeEnvValue("a$b$c")).toBe("a$$b$$c");
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });
});

describe("writeJsonAtomic", () => {
  test("creates the file with the given mode, not the default", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-json-atomic-"));
    try {
      const file = join(dir, "mcp-auth.json");
      const old = process.umask(0o022);
      try {
        writeJsonAtomic(file, { a: 1 }, 0o600);
      } finally {
        process.umask(old);
      }
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ a: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
