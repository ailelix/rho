import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedMcp, installedSkills } from "../../src/install/inventory.ts";

describe("installedSkills", () => {
  test("lists the agent dir's skills, each a directory with a SKILL.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-inv-"));
    try {
      expect(installedSkills(dir)).toEqual([]);
      mkdirSync(join(dir, "skills", "pdf-tools"), { recursive: true });
      writeFileSync(join(dir, "skills", "pdf-tools", "SKILL.md"), "---\nname: pdf-tools\n---\n");
      mkdirSync(join(dir, "skills", "not-a-skill"), { recursive: true });
      expect(installedSkills(dir)).toEqual([{ name: "pdf-tools", dir: join(dir, "skills", "pdf-tools") }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("installedMcp", () => {
  test("lists clean server commands and URLs without trust flags or mcp-exec unwrapping", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-inv-"));
    try {
      expect(installedMcp(dir)).toEqual([]);
      writeFileSync(join(dir, "mcp.json"), JSON.stringify({
        mcpServers: {
          docs: { command: "npx", args: ["-y", "docs@1.0.0"], env: { DOCS_TOKEN: "${DOCS_TOKEN}" } },
          argv: { command: ["uvx", "tool==2.0.0"] },
          browser: { url: "https://browser.example.com/mcp" },
        },
      }));
      expect(installedMcp(dir)).toEqual([
        { name: "argv", command: "uvx tool==2.0.0" },
        { name: "browser", url: "https://browser.example.com/mcp" },
        { name: "docs", command: "npx -y docs@1.0.0" },
      ]);
      writeFileSync(join(dir, "mcp.json"), "{nope");
      expect(installedMcp(dir)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
