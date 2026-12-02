import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isValidLogFilename,
  listLogFiles,
  parseLogLine,
  readLogSlice,
  RotatingFileSink,
  terminalTee,
} from "../../src/utils/log-file.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "rho-log-"));
  dirs.push(d);
  return d;
}

describe("RotatingFileSink", () => {
  test("writes synchronously and rotates by size keeping at most keep rotated files", () => {
    const dir = makeDir();
    const sink = new RotatingFileSink({ dir, maxBytes: 40, keep: 2 });
    sink.write("info", "2026-11-30T00:00:01.000Z INFO [a] first");
    sink.write("info", "2026-11-30T00:00:02.000Z INFO [a] second");
    sink.write("info", "2026-11-30T00:00:03.000Z INFO [a] third");
    sink.write("info", "2026-11-30T00:00:04.000Z INFO [a] fourth");

    expect(readFileSync(join(dir, "rho.log"), "utf8")).toContain("fourth");
    expect(readFileSync(join(dir, "rho.log.1"), "utf8")).toContain("third");
    expect(readFileSync(join(dir, "rho.log.2"), "utf8")).toContain("second");
    expect(existsSync(join(dir, "rho.log.3"))).toBe(false);
  });

  test("picks up an existing file's size, and recreates a log directory removed while running", () => {
    const dir = join(makeDir(), "logs");
    const sink = new RotatingFileSink({ dir, maxBytes: 60, keep: 1 });
    sink.write("info", "2026-11-30T00:00:01.000Z INFO [a] first");
    rmSync(dir, { recursive: true, force: true });
    sink.write("info", "2026-11-30T00:00:02.000Z INFO [a] second");
    expect(readFileSync(join(dir, "rho.log"), "utf8")).toBe("2026-11-30T00:00:02.000Z INFO [a] second\n");

    // A new sink on the same file counts what is already there: the next line overflows and rotates.
    const again = new RotatingFileSink({ dir, maxBytes: 60, keep: 1 });
    again.write("info", "2026-11-30T00:00:03.000Z INFO [a] third");
    expect(readFileSync(join(dir, "rho.log.1"), "utf8")).toContain("second");
    expect(readFileSync(join(dir, "rho.log"), "utf8")).toContain("third");
  });

  test("keep=0 drops rotated files when rotating", () => {
    const dir = makeDir();
    const sink = new RotatingFileSink({ dir, maxBytes: 30, keep: 0 });
    sink.write("info", "line-one-xxxxxxxxxxxxxxxxxxxx");
    sink.write("info", "line-two-yyyyyyyyyyyyyyyyyyyy");
    expect(readFileSync(join(dir, "rho.log"), "utf8")).toBe("line-two-yyyyyyyyyyyyyyyyyyyy\n");
    expect(existsSync(join(dir, "rho.log.1"))).toBe(false);
  });

  test("falls back to stderr once on write failure and never throws", () => {
    const dir = makeDir();
    // Create a regular file at the directory path so mkdir/append fails.
    const badDir = join(dir, "not-a-dir");
    writeFileSync(badDir, "blocker");
    const stderrLines: string[] = [];
    const sink = new RotatingFileSink({
      dir: badDir,
      maxBytes: 1024,
      keep: 2,
      stderr: (s) => stderrLines.push(s),
    });

    expect(() => sink.write("info", "first msg")).not.toThrow();
    expect(() => sink.write("warn", "second msg")).not.toThrow();
    expect(stderrLines.filter((l) => l.includes("falling back to stderr"))).toHaveLength(1);
    expect(stderrLines.some((l) => l.includes("first msg"))).toBe(true);
    expect(stderrLines.some((l) => l.includes("second msg"))).toBe(true);
  });

  test("terminalTee writes to stdout/stderr only when TTY", () => {
    const out: string[] = [];
    const err: string[] = [];
    const nonTty = terminalTee({
      stdoutIsTty: false,
      stderrIsTty: false,
      writeStdout: (s) => out.push(s),
      writeStderr: (s) => err.push(s),
    });
    expect(nonTty("info", "hello")).toBe(false);
    expect(nonTty("error", "boom")).toBe(false);
    expect(out).toEqual([]);
    expect(err).toEqual([]);

    const tty = terminalTee({
      stdoutIsTty: true,
      stderrIsTty: true,
      writeStdout: (s) => out.push(s),
      writeStderr: (s) => err.push(s),
    });
    expect(tty("info", "hello")).toBe(true);
    expect(tty("warn", "careful")).toBe(true);
    expect(out).toEqual(["hello\n"]);
    expect(err).toEqual(["careful\n"]);
  });
});

describe("log reader and parser", () => {
  test("validates log filenames strictly", () => {
    expect(isValidLogFilename("rho.log")).toBe(true);
    expect(isValidLogFilename("rho.log.1")).toBe(true);
    expect(isValidLogFilename("rho.log.12")).toBe(true);
    expect(isValidLogFilename("rho.log.0")).toBe(false);
    expect(isValidLogFilename("../rho.log")).toBe(false);
    expect(isValidLogFilename("other.log")).toBe(false);
  });

  test("parseLogLine parses standard rho log format and plain lines", () => {
    expect(parseLogLine("2026-11-30T10:00:00.123Z WARN [serve] low disk")).toEqual({
      raw: "2026-11-30T10:00:00.123Z WARN [serve] low disk",
      ts: "2026-11-30T10:00:00.123Z",
      level: "warn",
      ctx: "serve",
      msg: "low disk",
    });
    expect(parseLogLine("unformatted stack trace")).toEqual({
      raw: "unformatted stack trace",
      msg: "unformatted stack trace",
    });
  });

  test("readLogSlice supports tail, level/text filters, load-earlier, follow, and rotation detection", async () => {
    const dir = makeDir();
    const lines = [
      "2026-11-30T00:00:01.000Z DEBUG [a] trace detail",
      "2026-11-30T00:00:02.000Z INFO [serve] server boot",
      "2026-11-30T00:00:03.000Z WARN [cron] slow job alpha",
      "2026-11-30T00:00:04.000Z ERROR [web] auth failed alpha",
      "2026-11-30T00:00:05.000Z INFO [serve] ready",
    ];
    writeFileSync(join(dir, "rho.log"), lines.join("\n") + "\n");
    writeFileSync(join(dir, "rho.log.1"), "2026-11-29T23:59:59.000Z INFO [serve] older rotated\n");

    const files = await listLogFiles(dir);
    expect(files.map((f) => f.name)).toEqual(["rho.log", "rho.log.1"]);

    // Tail limit 2 + load earlier
    const page1 = await readLogSlice(dir, { limit: 2 });
    expect(page1.lines.map((l) => l.msg)).toEqual(["auth failed alpha", "ready"]);
    expect(page1.hasMore).toBe(true);

    const page2 = await readLogSlice(dir, { before: page1.startOffset, limit: 2 });
    expect(page2.lines.map((l) => l.msg)).toEqual(["server boot", "slow job alpha"]);
    expect(page2.hasMore).toBe(true);

    const page3 = await readLogSlice(dir, { before: page2.startOffset, limit: 2 });
    expect(page3.lines.map((l) => l.msg)).toEqual(["trace detail"]);
    expect(page3.hasMore).toBe(false);

    // Filter by level & text
    const filtered = await readLogSlice(dir, { level: "warn", q: "ALPHA" });
    expect(filtered.lines.map((l) => l.level)).toEqual(["warn", "error"]);

    // Follow new lines appended after endOffset
    writeFileSync(join(dir, "rho.log"), [...lines, "2026-11-30T00:00:06.000Z INFO [serve] live follow"].join("\n") + "\n");
    const followed = await readLogSlice(dir, { after: page1.endOffset });
    expect(followed.rotated).toBeUndefined();
    expect(followed.lines.map((l) => l.msg)).toEqual(["live follow"]);
    expect(followed.endOffset).toBeGreaterThan(page1.endOffset);

    // Rotation detection when file shrinks below `after`
    writeFileSync(join(dir, "rho.log"), "2026-11-30T00:01:00.000Z INFO [serve] fresh file\n");
    const rotated = await readLogSlice(dir, { after: followed.endOffset });
    expect(rotated.rotated).toBe(true);
    expect(rotated.lines.map((l) => l.msg)).toEqual(["fresh file"]);

    // Rotated file read
    const oldFile = await readLogSlice(dir, { file: "rho.log.1" });
    expect(oldFile.lines.map((l) => l.msg)).toEqual(["older rotated"]);
  });

  test("tolerates concurrent ENOENT during rotation and ignores symlinks", async () => {
    const dir = makeDir();
    // Pre-write >= maxBytes so next write considers rotating, but unlink rho.log on second sink or pre-rotate cleanly
    const sink1 = new RotatingFileSink({ dir, maxBytes: 20, keep: 2 });
    const sink2 = new RotatingFileSink({ dir, maxBytes: 20, keep: 2 });
    sink1.write("info", "2026-11-30T00:00:01.000Z INFO [a] 123456789012345");
    // Simulate concurrent rotation removing rho.log before sink2 writes
    unlinkSync(join(dir, "rho.log"));
    sink2.write("info", "2026-11-30T00:00:02.000Z INFO [a] second-after-concurrent-rotate");
    sink2.write("info", "2026-11-30T00:00:03.000Z INFO [a] third-still-writes");
    expect(readFileSync(join(dir, "rho.log"), "utf8")).toContain("third-still-writes");

    // Symlink log files are ignored by listLogFiles and refused by readLogSlice
    const outside = join(makeDir(), "secret.txt");
    writeFileSync(outside, "2026-11-30T00:00:01.000Z INFO [a] secret\n");
    symlinkSync(outside, join(dir, "rho.log.2"));
    const listed = await listLogFiles(dir);
    expect(listed.map((f) => f.name)).not.toContain("rho.log.2");
    const symSlice = await readLogSlice(dir, { file: "rho.log.2" });
    expect(symSlice.lines).toEqual([]);
  });
});
