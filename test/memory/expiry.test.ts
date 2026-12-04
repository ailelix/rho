import { describe, expect, test } from "bun:test";
import { expiryOf, isExpired, todayIn } from "../../src/memory/expiry.ts";

describe("expiryOf", () => {
  test("reads both forms of the marker", () => {
    expect(expiryOf("- deadline (2026-12-03, until 2026-12-15) submit the form")).toBe("2026-12-15");
    expect(expiryOf("- trip (until 2026-12-15) in Kyoto")).toBe("2026-12-15");
    expect(expiryOf("- extra spacing ( until  2026-12-15 )")).toBe("2026-12-15");
  });

  test("lines without a valid until never expire", () => {
    expect(expiryOf("- plain (2026-12-03) durable")).toBeUndefined();
    for (const line of [
      "(until 2026-13-01)",
      "(until 2026-02-30)",
      "(until 2026-04-31)",
      "(until 26-12-15)",
      "(until 2026-2-5)",
      "(until 2026-12-15",
      "(2026-12-03 until 2026-12-15)",
    ]) {
      expect(expiryOf(line)).toBeUndefined();
    }
  });

  test("a leap day is real only in a leap year", () => {
    expect(expiryOf("(until 2028-02-29)")).toBe("2028-02-29");
    expect(expiryOf("(until 2026-02-29)")).toBeUndefined();
  });
});

describe("isExpired", () => {
  test("the until day itself is still valid", () => {
    const line = "- deadline (2026-12-03, until 2026-12-15) submit";
    expect(isExpired(line, "2026-12-14")).toBe(false);
    expect(isExpired(line, "2026-12-15")).toBe(false);
    expect(isExpired(line, "2026-12-16")).toBe(true);
  });

  test("no marker or an invalid one is never expired", () => {
    expect(isExpired("- plain (2026-12-03) durable", "2026-12-16")).toBe(false);
    expect(isExpired("(until 2026-02-30) bad", "2026-12-16")).toBe(false);
  });

  test("a malformed today expires nothing", () => {
    expect(isExpired("(until 2026-01-01) old", "12/16/2026")).toBe(false);
  });
});

describe("todayIn", () => {
  test("the owner's zone decides the day", () => {
    const at = new Date("2026-12-15T23:30:00Z");
    expect(todayIn("UTC", at)).toBe("2026-12-15");
    expect(todayIn("Asia/Shanghai", at)).toBe("2026-12-16");
    const line = "- deadline (until 2026-12-15) submit";
    expect(isExpired(line, todayIn("UTC", at))).toBe(false);
    expect(isExpired(line, todayIn("Asia/Shanghai", at))).toBe(true);
  });

  test("a zone behind UTC is still on the previous day", () => {
    expect(todayIn("America/Los_Angeles", new Date("2026-12-16T02:00:00Z"))).toBe("2026-12-15");
  });
});
