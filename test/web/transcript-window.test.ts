import { describe, expect, test } from "bun:test";
import {
  earlierWindowStart,
  initialWindowStart,
  isAtBottom,
  windowOnFrame,
} from "../../web/src/lib/transcript-window.ts";

describe("transcript-window", () => {
  test("computes initial window start from transcript length", () => {
    expect(initialWindowStart(0)).toBe(0);
    expect(initialWindowStart(30)).toBe(0);
    expect(initialWindowStart(31)).toBe(1);
    expect(initialWindowStart(100)).toBe(70);
  });

  test("steps back earlier window start and clamps at 0", () => {
    expect(earlierWindowStart(70)).toBe(40);
    expect(earlierWindowStart(10)).toBe(0);
    expect(earlierWindowStart(0)).toBe(0);
  });

  test("checks whether scroll position is within slack of the bottom", () => {
    expect(isAtBottom(692, 300, 1000)).toBe(true);
    expect(isAtBottom(691, 300, 1000)).toBe(false);
  });

  test("a live item keeps the window; welcome and history reset it", () => {
    expect(windowOnFrame(40, "append", 101)).toBe(40);
    expect(windowOnFrame(40, "history", 101)).toBe(71);
    expect(windowOnFrame(40, "welcome", 10)).toBe(0);
  });
});
