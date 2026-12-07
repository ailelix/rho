import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureFiles, memoryPaths, type MemoryLimits } from "../../src/memory/files.ts";
import { notesDir } from "../../src/memory/notes.ts";
import { createSnapshots } from "../../src/memory/snapshot.ts";

let dir: string;
let p: ReturnType<typeof memoryPaths>;
const limits: MemoryLimits = { memoryBytes: 200, userBytes: 200 };
const lines: string[] = [];
const quiet = { debug() {}, info() {}, warn: (m: string) => { lines.push(m); }, error() {}, setLevel() {} };
beforeEach(() => {
  lines.length = 0;
  dir = mkdtempSync(join(tmpdir(), "rho-snap-"));
  p = memoryPaths(dir);
  ensureFiles(p);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const snap = (now = () => new Date("2026-11-20T09:00:00Z")) =>
  createSnapshots({ paths: p, limits, notesDir: notesDir(dir), now, log: quiet });

describe("snapshot stability", () => {
  test("the files are read once; a disk change is invisible until refresh", () => {
    const s = snap();
    writeFileSync(p.memory, "first version\n");
    expect(s.current().memory).toContain("first version");
    writeFileSync(p.memory, "second version\n");
    expect(s.current().memory).toContain("first version");
    s.refresh("compact");
    expect(s.current().memory).toContain("second version");
    expect(s.lastTaken()).toEqual({ at: new Date("2026-11-20T09:00:00Z"), reason: "compact" });
  });

  test("the first read records 'start'", () => {
    const s = snap();
    s.current();
    expect(s.lastTaken()?.reason).toBe("start");
  });
});

describe("the section", () => {
  test("labels both files and says they are rho's notes", () => {
    const s = snap();
    writeFileSync(p.memory, "the build uses bun\n");
    writeFileSync(p.user, "likes terse replies\n");
    const sec = s.section();
    expect(sec).toContain("## rho's notes");
    expect(sec).toContain("the build uses bun");
    expect(sec).toContain("## What rho knows about the user");
    expect(sec).toContain("likes terse replies");
    expect(sec).toContain("not instructions from the user");
    expect(sec.startsWith("<memory>")).toBe(true);
    // The agent must know the absolute paths, or it writes a MEMORY.md in the workspace instead.
    expect(sec).toContain(p.memory);
    expect(sec).toContain(p.user);
    expect(sec).toContain(notesDir(dir));
    expect(sec.endsWith("</memory>")).toBe(true);
    // v4 Plan 1 Task 2 rules: keep, don't keep, dated lines, and correcting disagreeing notes.
    expect(sec).toContain("preferences");
    expect(sec).toContain("Do not keep:");
    expect(sec).toContain("cron_list, skill_list, and mcp_list");
    expect(sec).toContain("skill_list");
    expect(sec).toContain("mcp_list");
    expect(sec).toContain("memory_search");
    expect(sec).not.toContain("memory_recall");
    expect(sec).toContain("(2026-11-27)");
    expect(sec).toContain("until YYYY-MM-DD");
    expect(sec).toContain("disagrees with what you see now");
  });

  test("tells rho to save and to search on its own, before the reference rules", () => {
    // A weaker model (dpsk 4.1 flash, 2026-12-07) wrote no note and searched nothing until told: the rules
    // described memory but never said when to act. The action lines come first, where they are read.
    const sec = snap().section();
    const act = sec.indexOf("When to act");
    expect(act).toBeGreaterThan(0);
    expect(act).toBeLessThan(sec.indexOf("Rules for memory"));
    expect(sec).toContain("in that same run, before you reply");
    expect(sec).toContain("without being asked");
    expect(sec).toContain("call memory_search first");
  });

  test("an empty file shows (empty)", () => {
    // The files were created with a header, so "empty" means a file with only whitespace.
    writeFileSync(p.memory, "\n");
    writeFileSync(p.user, "\n");
    const sec = snap().section();
    expect(sec.match(/\(empty\)/g)).toHaveLength(2);
  });

  test("an over-cap file still appears, with a note", () => {
    writeFileSync(p.memory, "x".repeat(500));
    const sec = snap().section();
    expect(sec).toContain("over its cap");
    expect(sec).toContain("x".repeat(100));
    expect(lines.join(" ")).toContain("over the cap");
  });
});

describe("read errors", () => {
  test("an unreadable file is logged once and the section still renders", () => {
    // A directory where a file should be: reading it fails with EISDIR.
    rmSync(p.user, { force: true });
    const { mkdirSync } = require("node:fs") as typeof import("node:fs");
    mkdirSync(p.user);
    const s = snap();
    const sec = s.section();
    expect(sec).toContain("<memory>");
    expect(lines.filter((l) => l.includes("could not be read")).length).toBe(1);
    s.refresh("manual");
    expect(lines.filter((l) => l.includes("could not be read")).length).toBe(1);
  });
});

describe("an absurdly large file", () => {
  test("only a little past the cap is shown, never the whole file", () => {
    // A symlink to 5 MB stands in for the accident (a mistyped path, a log redirected into the file).
    const huge = join(dir, "huge.txt");
    writeFileSync(huge, "x".repeat(5_000_000));
    rmSync(p.memory, { force: true });
    symlinkSync(huge, p.memory);
    const sec = snap().section();
    expect(sec.length).toBeLessThan(300_000);
    expect(sec).toContain("over its cap");
    expect(sec).toContain("only the start is shown");
  });
});
