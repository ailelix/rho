import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryPaths, type MemoryPaths } from "../../src/memory/files.ts";
import { createNoteIndex, notesDir } from "../../src/memory/notes.ts";
import { pruneExpiredMemory, pruneExpiredNotes, runUpkeepTask } from "../../src/memory/upkeep-run.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const today = new Date("2026-12-05T12:00:00Z");
const since = new Date("2026-12-01T00:00:00Z");

let dir: string;
let paths: MemoryPaths;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-expiry-"));
  paths = memoryPaths(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("pruneExpiredMemory", () => {
  test("removes only expired lines, keeps headers and valid facts, and counts per file", () => {
    writeFileSync(paths.memory, [
      "# rho's notes",
      "",
      "Durable facts and lessons worth keeping (one dated fact per line, e.g. `(2026-11-27)`).",
      "- deadline (2026-12-03, until 2026-12-04) submit the form",
      "- event (until 2026-12-05) concert today",
      "- later (2026-12-03, until 2026-12-06) still scheduled",
      "- plain (2026-12-03) durable",
      "- bad (until 2026-02-30) never expires",
      "",
    ].join("\n"));
    writeFileSync(paths.user, "- trip (until 2026-12-01) over\n- coffee: black\n");

    expect(pruneExpiredMemory({ paths, timeZone: "UTC", now: today, log: quiet })).toEqual({ memory: 1, user: 1 });

    const memory = readFileSync(paths.memory, "utf8");
    expect(memory).not.toContain("submit the form");
    expect(memory).toContain("concert today");
    expect(memory).toContain("still scheduled");
    expect(memory).toContain("- plain (2026-12-03) durable");
    expect(memory).toContain("never expires");
    expect(memory).toContain("Durable facts and lessons worth keeping");
    expect(readFileSync(paths.user, "utf8")).toBe("- coffee: black\n");
  });

  test("writes nothing when nothing is expired", () => {
    writeFileSync(paths.memory, "- later (until 2026-12-06) still scheduled\n");
    const past = new Date("2020-01-01T00:00:00Z");
    utimesSync(paths.memory, past, past);
    const before = statSync(paths.memory).mtimeMs;

    expect(pruneExpiredMemory({ paths, timeZone: "UTC", now: today, log: quiet })).toEqual({ memory: 0, user: 0 });
    expect(statSync(paths.memory).mtimeMs).toBe(before);
  });

  test("expiry is judged in the owner's zone", () => {
    const at = new Date("2026-12-15T23:30:00Z");
    writeFileSync(paths.memory, "- deadline (until 2026-12-15) submit\n");

    expect(pruneExpiredMemory({ paths, timeZone: "UTC", now: at, log: quiet })).toEqual({ memory: 0, user: 0 });
    expect(readFileSync(paths.memory, "utf8")).toContain("submit");
    expect(pruneExpiredMemory({ paths, timeZone: "Asia/Shanghai", now: at, log: quiet })).toEqual({ memory: 1, user: 0 });
    expect(readFileSync(paths.memory, "utf8")).not.toContain("submit");
  });
});

describe("runUpkeepTask deletes in code", () => {
  test("the deletion runs even when there are no new messages and the model is skipped", async () => {
    writeFileSync(paths.memory, "- old (until 2026-12-04) gone\n- next (until 2026-12-06) here\n");

    const out = await runUpkeepTask(dir, async () => {
      throw new Error("the model must not be called");
    }, { since, paths, timeZone: "UTC", now: today, log: quiet });

    expect(out).toEqual({ skipped: "no new messages since last upkeep" });
    const memory = readFileSync(paths.memory, "utf8");
    expect(memory).not.toContain("gone");
    expect(memory).toContain("here");
  });

  test("the deletion runs even when the model call fails", async () => {
    const sess = join(dir, "sessions", "tui", "s.jsonl");
    mkdirSync(join(sess, ".."), { recursive: true });
    writeFileSync(sess, `${JSON.stringify({ type: "message", timestamp: "2026-12-05T01:00:00Z", message: { role: "user", content: "hello" } })}\n`);
    utimesSync(sess, today, today);
    writeFileSync(paths.memory, "- old (until 2026-12-04) gone\n- next (until 2026-12-06) here\n");

    let failure = "";
    try {
      await runUpkeepTask(dir, async () => {
        throw new Error("model down");
      }, { since, paths, timeZone: "UTC", now: today, log: quiet });
    } catch (e) {
      failure = (e as Error).message;
    }
    expect(failure).toBe("model down");

    const memory = readFileSync(paths.memory, "utf8");
    expect(memory).not.toContain("gone");
    expect(memory).toContain("here");
  });
});

describe("pruneExpiredNotes", () => {
  test("removes expired lines, deletes empty notes, and leaves unparsable notes untouched", () => {
    const nDir = notesDir(dir);
    mkdirSync(nDir, { recursive: true });

    const partial = join(nDir, "partial.md");
    writeFileSync(
      partial,
      "---\nkeywords: [nas]\n---\n# NAS\n(2026-11-01, until 2026-11-30) x\n(2026-11-01) keep\n",
    );
    const allExpired = join(nDir, "gone.md");
    writeFileSync(allExpired, "---\nkeywords: [trip]\n---\n# Trip\n(2026-11-01, until 2026-11-30) only fact\n");
    const emptyNote = join(nDir, "empty.md");
    writeFileSync(emptyNote, "");
    const malformed = join(nDir, "bad.md");
    const badBytes = "---\nkeywords: [bad]\n(2026-11-01, until 2026-11-30) unclosed frontmatter\n";
    writeFileSync(malformed, badBytes);

    const res = pruneExpiredNotes({ dir: nDir, timeZone: "UTC", now: new Date("2026-12-06T12:00:00Z"), log: quiet });
    expect(res).toEqual({ lines: 2, deleted: 2 });
    expect(readFileSync(partial, "utf8")).toBe("---\nkeywords: [nas]\n---\n# NAS\n(2026-11-01) keep\n");
    expect(existsSync(allExpired)).toBe(false);
    expect(existsSync(emptyNote)).toBe(false);
    expect(readFileSync(malformed, "utf8")).toBe(badBytes);
  });

  test("runUpkeepTask prunes notes even when there are no messages", async () => {
    const nDir = notesDir(dir);
    mkdirSync(nDir, { recursive: true });
    writeFileSync(join(nDir, "expired.md"), "---\nkeywords: [x]\n---\n# X\n(until 2026-12-04) old\n");
    const index = createNoteIndex(nDir, quiet);

    const out = await runUpkeepTask(
      dir,
      async () => { throw new Error("the model must not be called"); },
      { since, paths, timeZone: "UTC", now: today, log: quiet, notes: { index, dir: nDir, genericShare: 0.1 } },
    );
    expect(out).toEqual({ skipped: "no new messages since last upkeep" });
    expect(existsSync(join(nDir, "expired.md"))).toBe(false);
  });
});
