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
      report, facts: "SKILL.md (2 KB), scripts/extract.sh (1 KB)",
    });
    expect(text.split("\n")[0]).toBe('🔍 Install skill "pdf-tools" from github.com/acme/skills#pdf-tools @ 3f2a91c');
    expect(text).toContain("Vetting: has concerns");
    expect(text).toContain("  scripts/extract.sh downloads a binary");
    // rho's list comes before the report, whole.
    expect(text.indexOf("SKILL.md (2 KB)")).toBeLessThan(text.indexOf("Vetting:"));

    const mcp = installPromptText({
      kind: "mcp", name: "docs", source: "npm", report: { ...report, verdict: "looks fine", text: "clean" },
      facts: "one server", mcp: { command: "npx -y docs@1.0.0", env: ["DOCS_TOKEN"] },
    });
    expect(mcp.split("\n")[0]).toBe('🔍 Install MCP server "docs" from npm @ unversioned');
    // rho's own list, the label included, holds the server's facts; the vetting block follows it.
    expect(mcp).toContain("rho's list:\none server\nCommand: npx -y docs@1.0.0\nEnvironment: DOCS_TOKEN");
    expect(mcp.indexOf("rho's list:")).toBeLessThan(mcp.indexOf("Vetting:"));
    // The coverage is the last thing shown.
    expect(mcp.split("\n").at(-1)).toBe(`Coverage: ${report.coverage}`);
  });
});

describe("the manifest check (T8)", () => {
  test("a file changed after vetting is refused at apply", async () => {
    const { dir, staged } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      const { computeFacts } = await import("../src/install/vet.ts");
      const manifest = computeFacts(staged).manifest;
      expect(applySkill({ staged, agentDir, manifest })).toEqual({ name: "pdf-tools" });
      // A second skill, whose staging changed since its facts were computed.
      const { dir: d2, staged: s2 } = stagedOne("other");
      const m2 = computeFacts(s2).manifest;
      writeFileSync(join(d2, "other", "SKILL.md"), "---\nname: other\n---\n# changed\n");
      expect(applySkill({ staged: s2, agentDir, manifest: m2 })).toEqual({ error: "The staged files changed after vetting; nothing was installed." });
      expect(existsSync(join(agentDir, "skills", "other"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

test("rho's list is never cut, however long the report", () => {
  const long = "x".repeat(5000);
  const text = installPromptText({
    kind: "skill", name: "n", source: "s", report: { verdict: "has concerns", text: long, coverage: "c" },
    facts: ["SKILL.md (2 KB)", "scripts/extract.sh (1 KB)", "lib/data.bin (40 KB)"].join("\n"),
  });
  expect(text.length).toBeLessThanOrEqual(1800);
  expect(text).toContain("rho's list:");
  expect(text).toContain("SKILL.md (2 KB)");
  expect(text).toContain("lib/data.bin (40 KB)");
  expect(text).toContain("Coverage: c");
});

test("a list longer than the budget stays whole; the report is dropped entirely", () => {
  const files = Array.from({ length: 200 }, (_, i) => `fixtures/file-${i}.txt (${i} KB)`).join("\n");
  const text = installPromptText({
    kind: "skill", name: "n", source: "s", report: { verdict: "looks fine", text: "a report that cannot fit", coverage: "c" },
    facts: files,
  });
  expect(text).toContain("fixtures/file-0.txt");
  expect(text).toContain("fixtures/file-199.txt");
  expect(text).not.toContain("a report that cannot fit");
  expect(text.length).toBeGreaterThan(1800); // defined: rho's list wins, the platform's limit then applies
});

test("coverage is shown on both a skill and a server", () => {
  const r = { verdict: "looks fine" as const, text: "", coverage: "read package.json only" };
  expect(installPromptText({ kind: "skill", name: "n", source: "s", report: r, facts: "SKILL.md (1)" }))
    .toContain("Coverage: read package.json only");
  expect(installPromptText({ kind: "mcp", name: "n", source: "npm", report: r, facts: "", mcp: { command: "npx x" } }))
    .toContain("Coverage: read package.json only");
});

test("the source shows its #path; dangerous is flagged with a warning sign", () => {
  const text = installPromptText({
    kind: "skill", name: "n", source: "github.com/acme/skills", path: "pdf-tools", commit: "3f2a91c",
    report: { verdict: "dangerous", text: "bad", coverage: "c" }, facts: "SKILL.md (1)",
  });
  expect(text.split("\n")[0]).toBe('🔍 Install skill "n" from github.com/acme/skills#pdf-tools @ 3f2a91c');
  expect(text).toContain("Vetting: ⚠️ dangerous");
});

describe("the MCP server shape (T10)", () => {
  test("a stdio server is written as command and args, and pi's config validator accepts it", async () => {
    const { validateMcpServerConfig } = await import("@earendil-works/pi-mcp");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      expect(applyMcp({ agentDir, name: "docs", server: { command: "npx", args: ["-y", "docs@1.0.0"] } })).toEqual({ name: "docs" });
      const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      const r = validateMcpServerConfig("docs", doc.mcpServers.docs);
      expect(r.kind).toBe("stdio");
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });

  test("a bad server name is refused with the fixed copy", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      const refused = applyMcp({ agentDir, name: "my server!", server: { command: "npx" } });
      expect("error" in refused && refused.error).toBe('The MCP server name "my server!" may use only letters, digits, "_" and "-".');
      expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });

  test("a literal env value's dollars are escaped so pi does not expand them; a !command runs as written", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      applyMcp({ agentDir, name: "docs", server: { command: "npx", env: { TOKEN: "a$b${c}d", KEY: "!op read $VAULT/doc" } } });
      const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      expect(doc.mcpServers.docs.env.TOKEN).toBe("a$$b$${c}d");
      // The command is what pi runs; doubling its dollars would change it from what the owner approved.
      expect(doc.mcpServers.docs.env.KEY).toBe("!op read $VAULT/doc");
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });
});
