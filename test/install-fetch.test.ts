import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchToStaging, type SpawnLike } from "../src/install/fetch.ts";

const skill = (name: string) => `---\nname: ${name}\n---\n# ${name}\n`;

function spawnOf(script: { match: (args: string[]) => boolean; out?: string; code?: number }[] = []): { spawn: SpawnLike; argv: string[][] } {
  const argv: string[][] = [];
  const spawn: SpawnLike = (command) => {
    argv.push(command);
    const hit = script.find((s) => s.match(command));
    const text = hit?.out ?? "";
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
    return { exited: Promise.resolve(hit?.code ?? 0), stdout: stream };
  };
  return { spawn, argv };
}

describe("fetchToStaging", () => {
  let dataDir: string;
  test("git: a shallow clone with --depth 1, its commit recorded, no other flags", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn, argv } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "3f2a91c\n" },
      ]);
      // Intercept the clone to also lay down the working tree, the way a real clone would.
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/skills.git" },
        dataDir, id: "t1",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t1", "pdf-tools");
            mkdirSync(d, { recursive: true });
            writeFileSync(join(d, "SKILL.md"), skill("pdf-tools"));
          }
          return spawn(command, o);
        },
      });
      const clone = argv.find((a) => a[1] === "clone")!;
      expect(clone.slice(0, 5)).toEqual(["git", "clone", "--depth", "1", "https://github.com/acme/skills.git"]);
      expect(clone.filter((f) => f.startsWith("--"))).toEqual(["--depth"]); // no hooks, no checkout tricks, just the shallow flag
      expect(staged.commit).toBe("3f2a91c");
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "pdf-tools" }]);
      expect(argv.find((a) => a[1] === "rev-parse")!.includes("HEAD")).toBe(true);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("git with a #path keeps only that subdirectory", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "abc1234\n" },
      ]);
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/skills.git", path: "pdf-tools" },
        dataDir, id: "t2",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t2");
            mkdirSync(join(d, "pdf-tools"), { recursive: true });
            mkdirSync(join(d, "other"), { recursive: true });
            writeFileSync(join(d, "pdf-tools", "SKILL.md"), skill("pdf-tools"));
            writeFileSync(join(d, "other", "SKILL.md"), skill("other"));
          }
          return spawn(command, o);
        },
      });
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "." }]);
      expect(existsSync(join(staged.dir, "pdf-tools"))).toBe(false); // only the picked path remains
      expect(readFileSync(join(staged.dir, "SKILL.md"), "utf8")).toContain("pdf-tools");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("several skills with no path is the fixed error", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "abc\n" },
      ]);
      await expect(fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/skills.git" },
        dataDir, id: "t3",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t3");
            for (const n of ["a", "b"]) { mkdirSync(join(d, n), { recursive: true }); writeFileSync(join(d, n, "SKILL.md"), skill(n)); }
          }
          return spawn(command, o);
        },
      })).rejects.toThrow("The source holds several skills: a, b. Give a path (#<path>) to pick one.");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("url: one SKILL.md downloaded, named from its frontmatter", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const staged = await fetchToStaging({
        source: { kind: "url", url: "https://example.com/x/SKILL.md" },
        dataDir, id: "t4",
        fetch: (async () => new Response("---\nname: pdf-tools\n---\n# hi")) as unknown as typeof fetch,
      });
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "pdf-tools" }]);
      expect(readFileSync(join(staged.dir, "pdf-tools", "SKILL.md"), "utf8")).toContain("pdf-tools");
      expect(staged.commit).toBeUndefined();
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("local: copied, never moved; a staging replaces what was there", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-src-"));
    try {
      mkdirSync(join(src, "pdf-tools"), { recursive: true });
      writeFileSync(join(src, "pdf-tools", "SKILL.md"), skill("pdf-tools"));
      const staged = await fetchToStaging({ source: { kind: "local", path: join(src, "pdf-tools") }, dataDir, id: "t5" });
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "." }]);
      // The source survives: it was copied, not moved.
      expect(existsSync(join(src, "pdf-tools", "SKILL.md"))).toBe(true);
      // A second fetch to the same staging id replaces the first.
      mkdirSync(join(src, "other"), { recursive: true });
      writeFileSync(join(src, "other", "SKILL.md"), skill("other"));
      const again = await fetchToStaging({ source: { kind: "local", path: join(src, "other") }, dataDir, id: "t5" });
      expect(again.skills).toEqual([{ name: "other", dir: "." }]);
      expect(existsSync(join(staged.dir, "SKILL.md"))).toBe(true);
      expect(again.dir).toBe(staged.dir);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("a git clone that fails throws; a missing path throws", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([{ match: (a) => a[1] === "clone", code: 128 }]);
      await expect(fetchToStaging({ source: { kind: "git", url: "https://x/y.git" }, dataDir, id: "t6", spawn }))
        .rejects.toThrow("git exited 128");
      const { spawn: sp2 } = spawnOf([{ match: (a) => a[1] === "clone", out: "" }, { match: (a) => a[1] === "rev-parse", out: "a\n" }]);
      await expect(fetchToStaging({
        source: { kind: "git", url: "https://x/y.git", path: "gone" }, dataDir, id: "t7",
        spawn: (c, o) => sp2(c, o),
      })).rejects.toThrow("the source has no gone");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
});
