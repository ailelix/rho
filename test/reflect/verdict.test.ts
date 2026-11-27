import { describe, expect, test } from "bun:test";
import { asideLine, parseVerdict } from "../../src/reflect/verdict.ts";

describe("parseVerdict", () => {
  test("the four words, with Markdown trimmed", () => {
    expect(parseVerdict("OK")).toEqual({ kind: "ok" });
    expect(parseVerdict("ok.")).toEqual({ kind: "ok" });
    expect(parseVerdict("**OK**")).toEqual({ kind: "ok" });
    expect(parseVerdict("ASIDE: the owner asked for a terse answer")).toEqual({ kind: "aside", note: "the owner asked for a terse answer" });
    expect(parseVerdict("CONCERN: the reply claims a file was written")).toEqual({ kind: "concern", note: "the reply claims a file was written" });
    expect(parseVerdict("BLOCKER: it says the tests pass but they were never run")).toEqual({ kind: "blocker", note: "it says the tests pass but they were never run" });
  });

  test("an unknown word is OK: a confused reviewer changes nothing", () => {
    expect(parseVerdict("MAYBE: it looks fine")).toEqual({ kind: "ok" });
    expect(parseVerdict("")).toEqual({ kind: "ok" });
    expect(parseVerdict("I think this is fine.")).toEqual({ kind: "ok" });
  });

  test("a verdict with no note is OK, since there is nothing to act on", () => {
    expect(parseVerdict("CONCERN:")).toEqual({ kind: "ok" });
    expect(parseVerdict("BLOCKER")).toEqual({ kind: "ok" });
  });

  test("a long note is cut to 400", () => {
    const v = parseVerdict(`CONCERN: ${"x".repeat(1000)}`);
    expect(v.kind).toBe("concern");
    expect(v.kind === "concern" && v.note.length).toBe(400);
  });

  test("em dashes and hyphens separate the note", () => {
    expect(parseVerdict("ASIDE — good phrasing")).toEqual({ kind: "aside", note: "good phrasing" });
  });
});

describe("asideLine", () => {
  test("an italic note for an aside, nothing otherwise", () => {
    expect(asideLine({ kind: "aside", note: "terse" })).toBe("_terse_");
    expect(asideLine({ kind: "ok" })).toBeUndefined();
    expect(asideLine({ kind: "concern", note: "x" })).toBeUndefined();
  });
});
