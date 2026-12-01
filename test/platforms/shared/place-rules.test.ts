import { describe, expect, test } from "bun:test";
import { shouldHandle } from "../../../src/platforms/shared/place-rules.ts";

describe("shouldHandle", () => {
  test("ignores bots and non-owners regardless of place", () => {
    expect(shouldHandle({ fromOwner: true, fromBot: true, direct: true, addressed: true, listed: true })).toBe(false);
    expect(shouldHandle({ fromOwner: false, fromBot: false, direct: true, addressed: true, listed: true })).toBe(false);
  });

  test("handles direct messages, addressed messages, and listed places from the owner", () => {
    expect(shouldHandle({ fromOwner: true, fromBot: false, direct: true, addressed: false, listed: false })).toBe(true);
    expect(shouldHandle({ fromOwner: true, fromBot: false, direct: false, addressed: true, listed: false })).toBe(true);
    expect(shouldHandle({ fromOwner: true, fromBot: false, direct: false, addressed: false, listed: true })).toBe(true);
  });

  test("ignores unaddressed messages in unlisted group places", () => {
    expect(shouldHandle({ fromOwner: true, fromBot: false, direct: false, addressed: false, listed: false })).toBe(false);
  });
});
