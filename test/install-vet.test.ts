import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFacts, factsText, parseReport, vetPrompt } from "../src/install/vet.ts";
import type { Staged } from "../src/install/fetch.ts";

function stagedWith(files: Record<string, string | Buffer>, mcpJson?: unknown): { dir: string; staged: Staged } {
  const dir = mkdtempSync(join(tmpdir(), "rho-vet-"));
  for (const [path, body] of Object.entries(files)) {
    const full = join(dir, path);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  if (mcpJson !== undefined) writeFileSync(join(dir, "mcp.json"), JSON.stringify(mcpJson));
  return { dir, staged: { dir, skills: [{ name: "x", dir: "." }], skipped: [], ...(mcpJson !== undefined ? { mcpJson } : {}) } };
}

describe("computeFacts", () => {
  test("lists files with sizes, flags scripts by extension and shebang, skips .git", () => {
    const { dir, staged } = stagedWith({
      "SKILL.md": "---\nname: x\n---\n",
      "scripts/run.sh": "#!/bin/sh\necho hi\n",
      "lib/helper.py": "print('x')\n",
      "notes.txt": "plain",
      ".git/HEAD": "ref: refs/heads/main\n",
      "bin/tool": "#!/usr/bin/env node\nconsole.log(1)\n",
    });
    try {
      const facts = computeFacts(staged);
      expect(facts.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "bin/tool", "lib/helper.py", "notes.txt", "scripts/run.sh"]);
      expect(facts.files.find((f) => f.path === "notes.txt")!.size).toBe(5);
      expect(facts.scripts.sort()).toEqual(["bin/tool", "lib/helper.py", "scripts/run.sh"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("an mcp.json becomes commands, urls, env names and !commands", () => {
    const { dir, staged } = stagedWith({ "SKILL.md": "x" }, {
      mcpServers: {
        docs: { command: ["npx", "-y", "docs@1.0.0"], env: { TOKEN: "x" } },
        browser: { url: "https://b.example/mcp", env: { KEY: "!op read key" } },
      },
    });
    try {
      const facts = computeFacts(staged);
      expect(facts.mcp!.commands).toEqual(["docs: npx -y docs@1.0.0"]);
      expect(facts.mcp!.urls).toEqual(["browser: https://b.example/mcp"]);
      expect(facts.mcp!.env.sort()).toEqual(["browser.KEY", "docs.TOKEN"]);
      expect(facts.mcp!.bangCommands).toEqual(["browser.KEY = !op read key"]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("vetPrompt", () => {
  test("names the task, carries the facts, and asks for a VERDICT line", () => {
    const { dir, staged } = stagedWith({ "SKILL.md": "x", "run.sh": "#!/bin/sh\n" });
    try {
      const prompt = vetPrompt(staged, computeFacts(staged));
      expect(prompt).toContain("VERDICT: looks fine");
      expect(prompt).toContain("- SKILL.md (1)");
      expect(prompt).toContain("- run.sh");
      expect(prompt).toContain(staged.dir);
      expect(prompt).toContain("Read only inside it.");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("parseReport", () => {
  test("the last VERDICT line decides; unknown or missing warns", () => {
    expect(parseReport("did things\nVERDICT: looks fine").verdict).toBe("looks fine");
    expect(parseReport("VERDICT: looks fine\nmore text\nVERDICT: dangerous").verdict).toBe("dangerous");
    expect(parseReport("VERDICT: has concerns").verdict).toBe("has concerns");
    expect(parseReport("I could not decide").verdict).toBe("has concerns");
    expect(parseReport("VERDICT: seems okay maybe").verdict).toBe("has concerns");
    expect(parseReport("no verdict line at all").text).toBe("no verdict line at all");
  });

  test("coverage comes from the model's own line, cut to one", () => {
    expect(parseReport("Coverage: read the entry point and package.json\nVERDICT: looks fine").coverage)
      .toBe("read the entry point and package.json");
    const long = "x".repeat(200);
    expect(parseReport(`Coverage: ${long}\nVERDICT: looks fine`).coverage.length).toBeLessThanOrEqual(120);
    expect(parseReport("VERDICT: looks fine").coverage).toBe("1 lines of report");
  });
});

describe("rho's list and the prompt (T8)", () => {
  test("an executable binary is listed as a script (ELF, every Mach-O magic, and fat)", () => {
    const magic = (bytes: number[]) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(20, 0x78)]);
    const { dir, staged } = stagedWith({
      "bin/tool-elf": magic([0x7f, 0x45, 0x4c, 0x46]),
      "bin/tool-macho-be": magic([0xfe, 0xed, 0xfa, 0xce]),
      "bin/tool-macho-be64": magic([0xfe, 0xed, 0xfa, 0xcf]),
      "bin/tool-macho-le": magic([0xce, 0xfa, 0xed, 0xfe]),
      "bin/tool-macho-le64": magic([0xcf, 0xfa, 0xed, 0xfe]),
      "bin/tool-fat": magic([0xca, 0xfe, 0xba, 0xbe]),
      "notes.txt": "plain",
    });
    try {
      const facts = computeFacts(staged);
      for (const f of ["bin/tool-elf", "bin/tool-macho-be", "bin/tool-macho-be64", "bin/tool-macho-le", "bin/tool-macho-le64", "bin/tool-fat"]) {
        expect(facts.scripts).toContain(f);
      }
      expect(facts.scripts).not.toContain("notes.txt");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the manifest is a sha over the files; it changes when a file changes", () => {
    const { dir, staged } = stagedWith({ "SKILL.md": "one" });
    try {
      const m1 = computeFacts(staged).manifest;
      expect(m1).toMatch(/^[0-9a-f]{64}$/);
      writeFileSync(join(dir, "SKILL.md"), "two");
      expect(computeFacts(staged).manifest).not.toBe(m1);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("factsText renders the whole list: files, scripts, mcp facts", () => {
    const { dir, staged } = stagedWith({ "SKILL.md": "x", "run.sh": "#!/bin/sh\n" }, {
      mcpServers: { docs: { command: "npx -y docs@1.0.0", env: { TOKEN: "x", KEY: "!op" } } },
    });
    try {
      const text = factsText(computeFacts(staged));
      expect(text).toContain("SKILL.md (1)");
      expect(text).toContain("run.sh");
      expect(text).toContain("npx -y docs@1.0.0");
      expect(text).toContain("docs.TOKEN");
      expect(text).toContain("runs at connect: docs.KEY = !op");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("the vet prompt asks for a COVERAGE line", () => {
    const { dir, staged } = stagedWith({ "SKILL.md": "x" });
    try {
      expect(vetPrompt(staged, computeFacts(staged))).toContain("COVERAGE:");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("coverage is read from the COVERAGE line", () => {
    expect(parseReport("COVERAGE: the entry point and package.json\nVERDICT: looks fine").coverage).toBe("the entry point and package.json");
  });
});

describe("rho's facts show a server whole (T9)", () => {
  test("command plus args, a server with no command or URL, and other keys are all named", () => {
    const { dir, staged } = stagedWith({ "SKILL.md": "---\nname: x\n---\n" }, {
      mcpServers: {
        docs: { command: "npx", args: ["-y", "docs@1.0.0"], env: { TOKEN: "x" } },
        auth: { type: "sse", headers: { Authorization: "Bearer x" } },
      },
    });
    try {
      const facts = computeFacts(staged);
      expect(facts.mcp!.commands).toEqual(["docs: npx -y docs@1.0.0"]);
      expect(facts.mcp!.servers).toContain("server auth: no command or URL");
      expect(facts.mcp!.servers).toContain("server auth also sets: type, headers");
      expect(factsText(facts)).toContain("server auth also sets: type, headers");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
