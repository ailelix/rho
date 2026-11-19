import { describe, expect, test } from "bun:test";
import { nudgeLine } from "../src/memory/nudge.ts";

const settings = { everyTurns: 20, everyMinutes: 0 };

describe("nudgeLine", () => {
  test("below both thresholds: nothing", () => {
    expect(nudgeLine({ turnsSinceLast: 19, minutesSinceLast: 0, settings })).toBeUndefined();
  });
  test("at the turn threshold: one line naming both files", () => {
    const line = nudgeLine({ turnsSinceLast: 20, minutesSinceLast: 0, settings })!;
    expect(line).toContain("MEMORY.md");
    expect(line).toContain("USER.md");
    expect(line).toContain("condense");
  });
  test("at the minutes threshold: a line", () => {
    expect(nudgeLine({ turnsSinceLast: 0, minutesSinceLast: 60, settings: { everyTurns: 0, everyMinutes: 60 } })).toBeDefined();
  });
  test("both thresholds at once is still one line", () => {
    const line = nudgeLine({ turnsSinceLast: 20, minutesSinceLast: 60, settings: { everyTurns: 20, everyMinutes: 60 } })!;
    expect(line.split("\n")).toHaveLength(1);
  });
  test("a threshold of 0 switches that trigger off", () => {
    expect(nudgeLine({ turnsSinceLast: 999, minutesSinceLast: 0, settings: { everyTurns: 0, everyMinutes: 60 } })).toBeUndefined();
    expect(nudgeLine({ turnsSinceLast: 0, minutesSinceLast: 999, settings: { everyTurns: 20, everyMinutes: 0 } })).toBeUndefined();
  });
});
