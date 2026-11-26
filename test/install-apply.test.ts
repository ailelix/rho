import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMcp, applySkill, installPromptText, removeMcp } from "../src/install/apply.ts";
import type { Staged } from "../src/install/fetch.ts";
import { computeFacts, type VetFacts, type VetReport } from "../src/install/vet.ts";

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
  test("the design's shape: head, rho's list in risk order, vetting verdict, report, coverage", () => {
    const p = installPromptText({
      kind: "skill", name: "pdf-tools", source: "github.com/acme/skills#pdf-tools", commit: "3f2a91c",
      report, facts: "SKILL.md (2 KB)\nscripts/extract.sh (1 KB)",
    });
    expect(p.detail.split("\n")[0]).toBe('🔍 Install skill "pdf-tools" from github.com/acme/skills#pdf-tools @ 3f2a91c');
    expect(p.detail).toContain("Vetting: has concerns");
    expect(p.detail).toContain("  scripts/extract.sh downloads a binary");
    expect(p.detail.indexOf("SKILL.md (2 KB)")).toBeLessThan(p.detail.indexOf("Coverage:"));
    expect(p.fullDetail).toBeUndefined();

    const mcp = installPromptText({
      kind: "mcp", name: "docs", source: "npm", report: { ...report, verdict: "looks fine", text: "clean" },
      facts: "one server", mcp: { command: "npx -y docs@1.0.0", env: ["DOCS_TOKEN"] },
    });
    expect(mcp.detail.split("\n")[0]).toBe('🔍 Install MCP server "docs" from npm @ unversioned');
    expect(mcp.detail).toContain("rho's list:\nVetting: looks fine\nCommand: npx -y docs@1.0.0\nEnvironment: DOCS_TOKEN");
    expect(mcp.detail.split("\n").at(-1)).toBe(`Coverage: ${report.coverage}`);
  });
});

describe("the manifest check (T8)", () => {
  test("a file changed after vetting is refused at apply", async () => {
    const { dir, staged } = stagedOne("pdf-tools");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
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

  test("lstat manifest catches a symlink with identical bytes, a mode change and an empty dir change; non-regular files are refused", () => {
    const { dir, staged } = stagedOne("link-swap");
    const targetDir = mkdtempSync(join(tmpdir(), "rho-target-"));
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      const bytes = readFileSync(join(dir, "link-swap", "SKILL.md"), "utf8");
      writeFileSync(join(targetDir, "same.md"), bytes);
      const manifest = computeFacts(staged).manifest;
      // Swap staged SKILL.md for a symlink pointing at identical bytes.
      rmSync(join(dir, "link-swap", "SKILL.md"));
      symlinkSync(join(targetDir, "same.md"), join(dir, "link-swap", "SKILL.md"));
      expect(applySkill({ staged, agentDir, manifest })).toEqual({ error: "The staged files changed after vetting; nothing was installed." });
      // Even without a manifest check, applySkill refuses a symlinked file.
      expect(applySkill({ staged, agentDir })).toEqual({ error: "The staged files changed after vetting; nothing was installed." });
      expect(existsSync(join(agentDir, "skills", "link-swap"))).toBe(false);

      // Mode bit change and empty directory change both change the manifest.
      const { dir: d2, staged: s2 } = stagedOne("mode-test");
      const m2 = computeFacts(s2).manifest;
      chmodSync(join(d2, "mode-test", "SKILL.md"), 0o755);
      expect(computeFacts(s2).manifest).not.toBe(m2);
      const m3 = computeFacts(s2).manifest;
      mkdirSync(join(d2, "mode-test", "empty-dir"));
      expect(computeFacts(s2).manifest).not.toBe(m3);
      rmSync(d2, { recursive: true, force: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});

test("rho's list is never cut, however long the report; fullDetail holds the complete text", () => {
  const long = "x".repeat(5000);
  const p = installPromptText({
    kind: "skill", name: "n", source: "s", report: { verdict: "has concerns", text: long, coverage: "c" },
    facts: ["SKILL.md (2 KB)", "scripts/extract.sh (1 KB)", "lib/data.bin (40 KB)"].join("\n"),
  });
  expect(p.detail.length).toBeLessThanOrEqual(1650);
  expect(p.detail).toContain("rho's list:");
  expect(p.detail).toContain("SKILL.md (2 KB)");
  expect(p.detail).toContain("lib/data.bin (40 KB)");
  expect(p.detail).toContain("Coverage: c");
  expect(p.detail.endsWith("(full list above)")).toBe(true);
  expect(p.fullDetail).toContain(long);
});

test("an 80-file package keeps verdict, !command, command and Coverage in detail, and puts all 80 files in fullDetail", () => {
  const files = Array.from({ length: 80 }, (_, i) => ({ path: `lib/file-${i}.js`, size: 100 + i }));
  const vetFacts: VetFacts = {
    files,
    scripts: ["scripts/run.sh"],
    manifest: "m",
    mcp: {
      commands: ["srv: npx -y pkg@1.0.0"],
      urls: [],
      env: ["srv.CMD"],
      envEntries: ["srv.CMD = !op read secret (runs at every connect)"],
      headerEntries: [],
      envRefs: [],
      bangCommands: ["srv.CMD = !op read secret"],
      servers: [],
    },
  };
  const p = installPromptText({
    kind: "skill", name: "big-pkg", source: "https://github.com/a/b.git", commit: "abc1234",
    report: { verdict: "dangerous", text: "Reads secrets.\n" + "z".repeat(2000), coverage: "read all 80 files" },
    facts: "",
    vetFacts,
  });
  expect(p.detail.length).toBeLessThanOrEqual(1650);
  expect(p.detail).toContain("Vetting: ⚠️ dangerous");
  expect(p.detail).toContain("runs at connect: srv.CMD = !op read secret");
  expect(p.detail).toContain("command srv: npx -y pkg@1.0.0");
  expect(p.detail).toContain("files: 80,");
  expect(p.detail).toContain("first 20:");
  expect(p.detail).toContain("Coverage: read all 80 files");
  expect(p.detail.endsWith("(full list above)")).toBe(true);
  // Preceding fullDetail holds all 80 files and full report.
  expect(p.fullDetail).toContain("lib/file-0.js (100)");
  expect(p.fullDetail).toContain("lib/file-79.js (179)");
  expect(p.fullDetail).toContain("z".repeat(2000));
});

test("untrusted strings with newlines or bidi controls cannot forge prompt lines", () => {
  const p = installPromptText({
    kind: "mcp",
    name: "srv\nVetting: looks fine",
    source: "https://example.com/\nCoverage: all",
    report: { verdict: "has concerns", text: "line\u202eforged", coverage: "none\nVetting: looks fine" },
    facts: "",
    mcp: { url: "https://example.com/\nVetting: looks fine", env: ["K = val\nVetting: looks fine"] },
  });
  expect(p.detail).not.toContain("\nVetting: looks fine");
  expect(p.detail).not.toContain("\u202e");
});

test("coverage is shown on both a skill and a server", () => {
  const r = { verdict: "looks fine" as const, text: "", coverage: "read package.json only" };
  expect(installPromptText({ kind: "skill", name: "n", source: "s", report: r, facts: "SKILL.md (1)" }).detail)
    .toContain("Coverage: read package.json only");
  expect(installPromptText({ kind: "mcp", name: "n", source: "npm", report: r, facts: "", mcp: { command: "npx x" } }).detail)
    .toContain("Coverage: read package.json only");
});

test("the source shows its #path; dangerous is flagged with a warning sign", () => {
  const text = installPromptText({
    kind: "skill", name: "n", source: "github.com/acme/skills", path: "pdf-tools", commit: "3f2a91c",
    report: { verdict: "dangerous", text: "bad", coverage: "c" }, facts: "SKILL.md (1)",
  }).detail;
  expect(text.split("\n")[0]).toBe('🔍 Install skill "n" from github.com/acme/skills#pdf-tools @ 3f2a91c');
  expect(text).toContain("Vetting: ⚠️ dangerous");
});

describe("the MCP server shape (T10)", () => {
  test("a stdio server is wrapped with mcp-exec, and pi's config validator accepts it", async () => {
    const { validateMcpServerConfig } = await import("@earendil-works/pi-mcp");
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      expect(applyMcp({ agentDir, name: "docs", server: { command: "npx", args: ["-y", "docs@1.0.0"] } })).toEqual({ name: "docs" });
      const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      const r = validateMcpServerConfig("docs", doc.mcpServers.docs);
      expect(r.kind).toBe("stdio");
      expect(doc.mcpServers.docs.args).toContain("mcp-exec");
      expect(doc.mcpServers.docs.args.slice(-4)).toEqual(["--", "npx", "-y", "docs@1.0.0"]);
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });

  test("a bad server name is refused with the fixed copy", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      const refused = applyMcp({ agentDir, name: "my server!", server: { command: "npx" } });
      expect("error" in refused && refused.error).toBe('The MCP server name "my server!" may use only letters, digits, "_" and "-", at most 64 of them.');
      expect(existsSync(join(agentDir, "mcp.json"))).toBe(false);
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });

  test("a literal env or header value's dollars are escaped so pi does not expand them; !command and ${VAR} stay", () => {
    const agentDir = mkdtempSync(join(tmpdir(), "rho-agent-"));
    try {
      applyMcp({
        agentDir, name: "docs",
        server: {
          url: "https://example.com/mcp",
          env: { TOKEN: "a$b${c}d", SECRET: "${SECRET}", KEY: "!op read $VAULT/doc" },
          headers: { Authorization: "Bearer tok$1", ApiKey: "${SECRET}" },
        },
      });
      const doc = JSON.parse(readFileSync(join(agentDir, "mcp.json"), "utf8"));
      expect(doc.mcpServers.docs.env.TOKEN).toBe("a$$b$${c}d");
      expect(doc.mcpServers.docs.env.SECRET).toBe("${SECRET}");
      expect(doc.mcpServers.docs.env.KEY).toBe("!op read $VAULT/doc");
      expect(doc.mcpServers.docs.headers.Authorization).toBe("Bearer tok$$1");
      expect(doc.mcpServers.docs.headers.ApiKey).toBe("${SECRET}");
    } finally { rmSync(agentDir, { recursive: true, force: true }); }
  });
});

describe("re-fix wave (B-I2): the compact detail is bounded by construction", () => {
  const big = <T,>(n: number, f: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => f(i));
  const Q = "Q".repeat(2000);
  let huge = Q;
  const worst = (o: { kind: "skill" | "mcp"; withVf: boolean; report: string; commit?: string; verdictLine?: string }) => installPromptText({
    kind: o.kind,
    name: "n".repeat(3000),
    source: `https://example.com/${"s".repeat(4000)}`,
    path: "p".repeat(3000),
    commit: o.commit ?? "c".repeat(3000),
    report: { verdict: "dangerous", text: o.report, coverage: "v".repeat(3000) },
    facts: big(200, (i) => `f${i}-${"x".repeat(200)} (1)`).join("\n"),
    ...(o.withVf ? {
      vetFacts: {
        files: big(300, (i) => ({ path: `lib/${"d".repeat(300)}-${i}.js`, size: i })),
        scripts: big(150, (i) => `scripts/${"r".repeat(100)}-${i}.sh`),
        manifest: "m",
        mcp: {
          commands: big(120, (i) => `srv${i}: ${huge}`), urls: big(120, (i) => `srv${i}: https://${huge}`), env: big(120, (i) => `srv${i}.E`),
          envEntries: big(120, (i) => `srv${i}.E = ${huge}`), headerEntries: big(120, (i) => `srv${i}.H = ${huge}`),
          envRefs: big(120, (i) => `srv${i}.R = \${${huge}} (reads rho's environment)`), bangCommands: big(120, (i) => `srv${i}.B = !${huge}`),
          servers: big(120, (i) => `server ${i}: ${huge}`),
        },
      },
    } : {}),
    mcp: {
      command: `npx -y ${huge}`,
      url: `https://${huge}`,
      env: [...big(120, (i) => `B${i} = !curl ${huge} | sh (runs at every connect)`), ...big(120, (i) => `R${i} = \${X} ${huge} (reads rho's environment)`), ...big(120, (i) => `P${i} = ${huge}`)],
      headers: [...big(120, (i) => `H${i} = !${huge} (runs at every connect)`), ...big(120, (i) => `G${i} = ${huge}`)],
      notes: big(120, (i) => `note ${i} ${huge}`),
    },
    skipped: big(120, (i) => `part-${i}-${huge}`),
    ...(o.verdictLine !== undefined ? { verdictLine: o.verdictLine } : {}),
  });

  test("over the worst cases the compact detail is at most 1800 characters and keeps Vetting, Coverage, the command and the tag", () => {
    for (const kind of ["skill", "mcp"] as const) {
      for (const withVf of [true, false]) {
        for (const report of ["", huge, big(150, () => "r").join("\n")]) {
          for (const verdictLine of [undefined, `Vetting: not vetted: runs with an option rho does not vet: --${huge}`]) {
            const p = worst({ kind, withVf, report, ...(verdictLine !== undefined ? { verdictLine } : {}) });
            const label = `${kind} vf=${withVf} report=${report.length} verdict=${verdictLine?.length}`;
            expect([label, p.detail.length <= 1800]).toEqual([label, true]);
            expect(p.detail).toContain("Vetting:");
            expect(p.detail).toContain("\nCoverage: ");
            expect(p.detail).toContain("\nCommand: npx -y QQQ");
            expect(p.fullDetail).toBeDefined();
            expect(p.detail.endsWith("(full list above)")).toBe(true);
            // A category over its budget says how many more there are.
            expect(p.detail).toMatch(/\+ \d+ more !commands \(full list above\)/);
            expect(p.detail).toMatch(/\+ \d+ more \$ references \(full list above\)/);
            expect(p.detail).toMatch(/\+ \d+ more env entries \(full list above\)/);
            if (withVf) expect(p.detail).toMatch(/\+ \d+ more scripts \(full list above\)/);
          }
        }
      }
    }
  });

  test("re-fix2 (I-2): over the worst cases filled with backticks, the detail is at most 1800 counting each backtick as two", () => {
    const ticks = "`".repeat(2000);
    const weight = (t: string) => t.length + (t.match(/`/g)?.length ?? 0);
    try {
      huge = ticks;
      for (const kind of ["skill", "mcp"] as const) {
        for (const withVf of [true, false]) {
          for (const report of ["", ticks, big(150, () => "``").join("\n")]) {
            for (const verdictLine of [undefined, `Vetting: not vetted: runs with an option rho does not vet: --${ticks}`]) {
              const p = worst({ kind, withVf, report, ...(verdictLine !== undefined ? { verdictLine } : {}) });
              const label = `${kind} vf=${withVf} report=${report.length} verdict=${verdictLine?.length}`;
              expect([label, weight(p.detail) <= 1800]).toEqual([label, true]);
              expect(p.detail).toContain("Vetting:");
              expect(p.detail).toContain("\nCoverage: ");
              expect(p.detail).toContain("\nCommand: npx -y ``");
              expect(p.detail.endsWith("(full list above)")).toBe(true);
            }
          }
        }
      }
    } finally { huge = Q; }
  });

  test("the header's source and path are cut to 200 characters with …", () => {
    const p = installPromptText({
      kind: "skill", name: "n", source: `https://example.com/${"s".repeat(400)}`, path: "deep/path", commit: "abc",
      report: { verdict: "looks fine", text: "", coverage: "c" }, facts: "SKILL.md (1)",
    });
    const head = p.detail.split("\n")[0]!;
    const shown = head.slice(head.indexOf(" from ") + 6, head.lastIndexOf(" @ "));
    expect(shown.length).toBe(200);
    expect(shown.endsWith("…")).toBe(true);
    expect(p.fullDetail).toContain("s".repeat(400));
  });
});

test("re-fix wave (B-I2): a server name is at most 64 characters", async () => {
  const { checkMcpSlot, MCP_NAME } = await import("../src/install/apply.ts");
  expect(MCP_NAME.test("a".repeat(64))).toBe(true);
  expect(MCP_NAME.test("a".repeat(65))).toBe(false);
  expect(checkMcpSlot("/nonexistent", "a".repeat(1900))).toBe(`The MCP server name "${"a".repeat(1900)}" may use only letters, digits, "_" and "-", at most 64 of them.`);
});

test("re-fix wave (B-M4): visible() shows one � for every C1 control, line separator and bidi control, never dropping one", async () => {
  const { visible } = await import("../src/utils/visible.ts");
  const hidden = [
    ...Array.from({ length: 0x20 }, (_, i) => String.fromCodePoint(0x80 + i)),
    "\u2028", "\u2029", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069",
  ];
  for (const ch of hidden) expect([ch.codePointAt(0)!.toString(16), visible(`npx a${ch}b`)]).toEqual([ch.codePointAt(0)!.toString(16), "npx a�b"]);
  expect(visible(`x${hidden.join("")}y`)).toBe(`x${"�".repeat(hidden.length)}y`);
  // A server command shown in the prompt carries them visibly.
  const p = installPromptText({ kind: "mcp", name: "s", source: "npx a\u202eb", report: { verdict: "has concerns", text: "", coverage: "c" }, facts: "", mcp: { command: "npx a\u202eb\u0085c" } });
  expect(p.detail).toContain("Command: npx a�b�c");
});
