import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recall, readBounded } from "../../src/memory/recall.ts";
import { RECALL_END, RECALL_HEAD } from "../../src/memory/notes.ts";

let root: string;
let sessions: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rho-recall-"));
  sessions = join(root, "sessions", "discord");
  mkdirSync(sessions, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A pi session file: a session header, then message rows. */
function sessionFile(name: string, turns: { role: string; text: string; at: string }[]) {
  const lines = [
    JSON.stringify({ type: "session", version: 3, id: name, timestamp: turns[0]?.at ?? "2026-11-20T09:00:00Z" }),
    ...turns.map((t, i) => JSON.stringify({
      type: "message", id: `m${i}`, timestamp: t.at,
      message: { role: t.role, content: [{ type: "text", text: t.text }] },
    })),
  ];
  writeFileSync(join(sessions, name), `${lines.join("\n")}\n`);
}

describe("recall", () => {
  test("finds a turn, with its role and time", () => {
    sessionFile("2026-11-20T09-00-00.jsonl", [
      { role: "user", text: "the deployment failed again", at: "2026-11-20T09:00:01Z" },
      { role: "assistant", text: "the disk was full", at: "2026-11-20T09:00:02Z" },
    ]);
    const hits = recall("deployment", { root });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.role).toBe("owner");
    expect(hits[0]!.at.toISOString()).toBe("2026-11-20T09:00:01.000Z");
    expect(hits[0]!.snippet).toContain("deployment failed");
  });

  test("a two-character Chinese query matches", () => {
    sessionFile("2026-11-20T10-00-00.jsonl", [
      { role: "user", text: "把部署脚本改一下", at: "2026-11-20T10:00:01Z" },
    ]);
    const hits = recall("部署", { root });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.snippet).toContain("部署脚本");
  });

  test("two terms require both, in any order and case", () => {
    sessionFile("2026-11-20T11-00-00.jsonl", [
      { role: "user", text: "Deploy the BUILDER", at: "2026-11-20T11:00:01Z" },
      { role: "user", text: "deploy something else", at: "2026-11-20T11:00:02Z" },
    ]);
    expect(recall("builder deploy", { root })).toHaveLength(1);
  });

  test("regex metacharacters are literal", () => {
    sessionFile("2026-11-20T12-00-00.jsonl", [
      { role: "user", text: "check a.b now", at: "2026-11-20T12:00:01Z" },
      { role: "user", text: "check axb now", at: "2026-11-20T12:00:02Z" },
    ]);
    expect(recall("a.b", { root })).toHaveLength(1);
    expect(recall("(x)", { root })).toHaveLength(0);
  });

  test("the result stops at the limit and the character budget", () => {
    sessionFile("2026-11-20T13-00-00.jsonl", Array.from({ length: 30 }, (_, i) => ({
      role: "user", text: `deploy number ${i}`, at: `2026-11-20T13:00:${String(i).padStart(2, "0")}Z`,
    })));
    expect(recall("deploy", { root, limit: 5 })).toHaveLength(5);
    // Each snippet of "deploy number N" is short, so the budget bounds the count rather than one hit.
    const few = recall("deploy", { root, maxChars: 60 });
    expect(few.reduce((n, h) => n + h.snippet.length, 0)).toBeLessThanOrEqual(60);
    expect(few.length).toBeLessThan(30);
  });

  test("a malformed line is skipped", () => {
    const f = join(sessions, "2026-11-20T14-00-00.jsonl");
    writeFileSync(f, `${JSON.stringify({ type: "session" })}\n{"half": \n${JSON.stringify({ type: "message", timestamp: "2026-11-20T14:00:01Z", message: { role: "user", content: "deploy please" } })}\n`);
    expect(recall("deploy", { root })).toHaveLength(1);
  });

  test("newest session first on a tie", () => {
    sessionFile("2026-11-20T15-00-00.jsonl", [{ role: "user", text: "deploy", at: "2026-11-20T15:00:01Z" }]);
    sessionFile("2026-11-21T15-00-00.jsonl", [{ role: "user", text: "deploy", at: "2026-11-21T15:00:01Z" }]);
    // recall orders by each file's mtime. Two files written back to back can share one (a coarse-timestamp file
    // system such as btrfs under ~), so the mtimes are set as the sessions' own times.
    utimesSync(join(sessions, "2026-11-20T15-00-00.jsonl"), new Date("2026-11-20T15:00:01Z"), new Date("2026-11-20T15:00:01Z"));
    utimesSync(join(sessions, "2026-11-21T15-00-00.jsonl"), new Date("2026-11-21T15:00:01Z"), new Date("2026-11-21T15:00:01Z"));
    const hits = recall("deploy", { root });
    expect(hits[0]!.at.toISOString()).toBe("2026-11-21T15:00:01.000Z");
  });

  test("an empty query finds nothing; a missing root is not an error", () => {
    expect(recall("   ", { root })).toEqual([]);
    expect(recall("x", { root: join(root, "nope") })).toEqual([]);
  });

  test("readBounded reads the tail starting at the first full line so recent turns remain searchable", () => {
    const file = join(sessions, "tail.jsonl");
    const early = JSON.stringify({
      type: "message", id: "old", timestamp: "2026-11-20T09:00:00Z",
      message: { role: "user", content: [{ type: "text", text: "early-needle-should-be-trimmed" }] },
    });
    const filler = JSON.stringify({
      type: "message", id: "mid", timestamp: "2026-11-20T09:05:00Z",
      message: { role: "user", content: [{ type: "text", text: "f".repeat(200) }] },
    });
    const late = JSON.stringify({
      type: "message", id: "new", timestamp: "2026-11-20T09:10:00Z",
      message: { role: "user", content: [{ type: "text", text: "late-needle-must-survive" }] },
    });
    writeFileSync(file, `${early}\n${filler}\n${late}\n`);

    const tail = readBounded(file, Buffer.byteLength(late) + 80);
    expect(tail).not.toContain("early-needle-should-be-trimmed");
    expect(tail).toContain("late-needle-must-survive");
    // Starts cleanly on a JSON line (not a truncated mid-line fragment)
    expect(tail.trimStart().startsWith("{")).toBe(true);
  });

  test("strips recall blocks from user messages before matching", () => {
    const block = `${RECALL_HEAD}\n<note id="nas" rev="12345678">\n2080Ti secret-needle\n</note>\n${RECALL_END}`;
    sessionFile("2026-11-22T09-00-00.jsonl", [
      { role: "user", text: `${block}\n\nhi`, at: "2026-11-22T09:00:01Z" },
    ]);
    expect(recall("secret-needle", { root })).toEqual([]);
    const hits = recall("hi", { root });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.snippet).toBe("hi");
  });
});
