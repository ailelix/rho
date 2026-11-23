import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inside, parseSource, plainName, skillNameOf, type Source } from "../src/install/source.ts";

const errorOf = (r: Source | { error: string }): string | undefined => ("error" in r ? r.error : undefined);

describe("parseSource", () => {
  test("a .git URL, with and without a #path", () => {
    expect(parseSource("https://github.com/acme/skills.git", () => false)).toEqual({ kind: "git", url: "https://github.com/acme/skills.git" });
    expect(parseSource("https://github.com/acme/skills.git#pdf-tools", () => false))
      .toEqual({ kind: "git", url: "https://github.com/acme/skills.git", path: "pdf-tools" });
  });

  test("GitHub's /tree/<ref>/<path> form narrows a git source", () => {
    expect(parseSource("https://github.com/acme/skills/tree/main/pdf-tools", () => false))
      .toEqual({ kind: "git", url: "https://github.com/acme/skills", path: "pdf-tools" });
  });

  test("an HTTPS URL of a SKILL.md is a url source", () => {
    expect(parseSource("https://example.com/skills/pdf/SKILL.md", () => false)).toEqual({ kind: "url", url: "https://example.com/skills/pdf/SKILL.md" });
  });

  test("a local path that exists is local; anything else is the fixed error", () => {
    expect(parseSource("/home/o/skills/pdf", () => true)).toEqual({ kind: "local", path: "/home/o/skills/pdf" });
    expect(errorOf(parseSource("/home/o/nope", () => false))).toBe("Not a source: /home/o/nope. Give a git URL, an HTTPS URL of a SKILL.md, or a local path.");
    expect(errorOf(parseSource("https://example.com/what", () => false)) ?? "").toContain("Not a source");
    expect(errorOf(parseSource("", () => true)) ?? "").toContain("Not a source");
    expect(errorOf(parseSource("https://github.com/x/y.git#", () => false)) ?? "").toContain("Not a source");
  });

  test("a directory that exists on disk parses as local", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-src-"));
    try {
      expect(parseSource(dir, (p) => p === dir)).toEqual({ kind: "local", path: dir });
      mkdirSync(join(dir, "sub"), { recursive: true });
      writeFileSync(join(dir, "sub", "SKILL.md"), "---\nname: sub\n---\n");
      expect(parseSource(join(dir, "sub"), () => true)).toEqual({ kind: "local", path: join(dir, "sub") });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("skillNameOf", () => {
  test("the frontmatter's name wins; the fallback drops .md", () => {
    expect(skillNameOf("---\nname: pdf-tools\ndescription: x\n---\n# PDF", "fallback")).toBe("pdf-tools");
    expect(skillNameOf("# No frontmatter", "pdf-tools.md")).toBe("pdf-tools");
    expect(skillNameOf("---\nname:   \n---\nbody", "Fallback.md")).toBe("Fallback");
  });
});

describe("untrusted sources", () => {
  test("http:// is refused", () => {
    for (const arg of ["http://example.com/x.git", "http://example.com/x/SKILL.md", "http://example.com/x.git#a", "http://github.com/a/b/tree/main/c"]) {
      expect(parseSource(arg, () => false)).toEqual({ error: "Only https:// sources are fetched." });
    }
  });

  test("plainName takes one plain segment and nothing else", () => {
    for (const ok of ["pdf-tools", "a", "A1._-b", "x".repeat(64)]) expect(plainName(ok)).toBe(true);
    for (const bad of ["", ".", "..", "../x", "a/b", "a\\b", ".hidden", "-x", "a b", "a\nb", "x".repeat(65), "é"]) expect(plainName(bad)).toBe(false);
  });

  test("inside is by path, not by prefix", () => {
    expect(inside("/a/b", "/a/b")).toBe(true);
    expect(inside("/a/b", "/a/b/c/../d")).toBe(true);
    expect(inside("/a/b", "/a/b/../c")).toBe(false);
    expect(inside("/a/b", "/a/bc")).toBe(false);
  });
});
