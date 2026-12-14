import { afterEach, describe, expect, test } from "bun:test";
import { canLeave, setLeaveGuard } from "../../web/src/lib/leave-guard.ts";

describe("leave guard", () => {
  afterEach(() => setLeaveGuard(null));

  test("with no guard, leaving needs no question", () => {
    let asked = 0;
    expect(canLeave(() => { asked++; return false; })).toBe(true);
    expect(asked).toBe(0);
  });

  test("a guard with nothing unsaved lets the owner leave without a question", () => {
    setLeaveGuard(() => false);
    let asked = 0;
    expect(canLeave(() => { asked++; return false; })).toBe(true);
    expect(asked).toBe(0);
  });

  test("unsaved work asks, and the answer decides", () => {
    setLeaveGuard(() => true);
    expect(canLeave(() => false)).toBe(false);
    expect(canLeave(() => true)).toBe(true);
  });
});
