import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installedMcp, installedSkills } from "../src/install/inventory.ts";

describe("installedSkills", () => {
  test("lists the agent dir's skills, each a directory with a SKILL.md", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-inv-"));
    try {
      expect(installedSkills(dir)).toEqual([]);
      mkdirSync(join(dir, "skills", "pdf-tools"), { recursive: true });
      writeFileSync(join(dir, "skills", "pdf-tools", "SKILL.md"), "---\nname: pdf-tools\n---\n");
      mkdirSync(join(dir, "skills", "not-a-skill"), { recursive: true }); // no SKILL.md
      expect(installedSkills(dir)).toEqual([{ name: "pdf-tools", dir: join(dir, "skills", "pdf-tools") }]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

import { wrapMcpCommand } from "../src/mcp-exec.ts";

describe("installedMcp", () => {
  test("lists the servers with their command or url and trust, unwrapping mcp-exec", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-inv-"));
    try {
      expect(installedMcp(dir, [])).toEqual([]);
      const wrapped = wrapMcpCommand("npx", ["-y", "docs@1.0.0"], ["DOCS_TOKEN"]);
      writeFileSync(join(dir, "mcp.json"), JSON.stringify({
        mcpServers: {
          docs: { command: wrapped.command, args: wrapped.args },
          argv: { command: ["uvx", "tool"] },
          browser: { url: "https://browser.example.com/mcp" },
        },
      }));
      expect(installedMcp(dir, ["docs"])).toEqual([
        { name: "argv", command: "uvx tool", trusted: false },
        { name: "browser", url: "https://browser.example.com/mcp", trusted: false },
        { name: "docs", command: "npx -y docs@1.0.0", trusted: true },
      ]);
      // A bad mcp.json reads as none, rather than breaking a listing.
      writeFileSync(join(dir, "mcp.json"), "{nope");
      expect(installedMcp(dir, [])).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
