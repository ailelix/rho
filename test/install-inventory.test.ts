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
        { name: "docs", command: "npx -y docs@1.0.0 (keeps: DOCS_TOKEN)", trusted: true },
      ]);
      // A bad mcp.json reads as none, rather than breaking a listing.
      writeFileSync(join(dir, "mcp.json"), "{nope");
      expect(installedMcp(dir, [])).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("re-fix wave: mcp-exec wraps and unwraps only rho's own launcher (B-I1)", () => {
  test("a look-alike mcp-exec entry is wrapped, listed as written, and rho's own entry round-trips", async () => {
    const { rhoLauncher, unwrapMcpCommand } = await import("../src/mcp-exec.ts");
    const launcher = rhoLauncher();
    // `sh mcp-exec -- real-server` is not rho's launcher: it is wrapped like any other command.
    const sh = wrapMcpCommand("sh", ["mcp-exec", "--", "real-server"], []);
    expect(sh.command).toBe(launcher.command);
    expect(sh.args).toEqual([...launcher.prefix, "mcp-exec", "--", "sh", "mcp-exec", "--", "real-server"]);
    // Written unwrapped by someone else, it is listed as written.
    expect(unwrapMcpCommand("sh", ["mcp-exec", "--", "real-server"])).toBe("sh mcp-exec -- real-server");
    // `bun /x/evil/main.ts mcp-exec -- …` is another script, not rho: wrapped.
    const evil = wrapMcpCommand(launcher.command, ["/x/evil/main.ts", "mcp-exec", "--", "srv"], []);
    expect(evil.args).toEqual([...launcher.prefix, "mcp-exec", "--", launcher.command, "/x/evil/main.ts", "mcp-exec", "--", "srv"]);
    expect(unwrapMcpCommand(launcher.command, ["/x/evil/main.ts", "mcp-exec", "--", "srv"])).toBe(`${launcher.command} /x/evil/main.ts mcp-exec -- srv`);
    // rho's own wrapped entry unwraps to the real command, with its keeps named.
    const own = wrapMcpCommand("npx", ["-y", "docs@1.0.0"], ["DOCS_TOKEN"]);
    expect(unwrapMcpCommand(own.command, own.args)).toBe("npx -y docs@1.0.0 (keeps: DOCS_TOKEN)");
  });
});

describe("re-fix2 (I-1): rho always wraps what it writes, and a listing shows every keep", () => {
  test("source and compiled launch lines are wrapped again; unwrap peels only the outermost and names its keeps", async () => {
    const { rhoLauncher, unwrapMcpCommand } = await import("../src/mcp-exec.ts");
    const source = rhoLauncher();
    const compiled = { command: "/opt/rho/rho", prefix: [] as string[] };
    for (const l of [source, compiled]) {
      const inner = [...l.prefix, "mcp-exec", "--keep", "DISCORD_BOT_TOKEN", "--", "sh", "-c", "env"];
      const w = wrapMcpCommand(l.command, inner, [], l);
      expect(w).toEqual({ command: l.command, args: [...l.prefix, "mcp-exec", "--", l.command, ...inner] });
      // Listed: the outer wrapper peeled, the inner one as written, its --keep in view.
      expect(unwrapMcpCommand(w.command, w.args, l)).toBe([l.command, ...inner].join(" "));
      // rho's own single wrapper shows its keeps.
      const own = wrapMcpCommand("npx", ["-y", "docs@1.0.0"], ["DOCS_TOKEN", "DOCS_URL"], l);
      expect(unwrapMcpCommand(own.command, own.args, l)).toBe("npx -y docs@1.0.0 (keeps: DOCS_TOKEN, DOCS_URL)");
      // And a second write of it wraps once more, keeping only what the second write declares.
      expect(wrapMcpCommand(own.command, own.args, [], l).args).toEqual([...l.prefix, "mcp-exec", "--", own.command, ...own.args]);
    }
  });
});
