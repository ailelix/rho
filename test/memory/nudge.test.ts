import { describe, expect, test } from "bun:test";
import { nudgeLine } from "../../src/memory/nudge.ts";

const settings = { everyTurns: 20, everyMinutes: 0 };

describe("nudgeLine", () => {
  test("below both thresholds: nothing", () => {
    expect(nudgeLine({ turnsSinceLast: 19, minutesSinceLast: 0, settings })).toBeUndefined();
  });
  test("at the turn threshold: one line naming both files", () => {
    const line = nudgeLine({ turnsSinceLast: 20, minutesSinceLast: 0, settings })!;
    expect(line).toContain("MEMORY.md");
    expect(line).toContain("USER.md");
    expect(line).toContain("notes");
    expect(line).toContain("memory/");
    expect(line).toContain("condense");
    expect(line).toContain("2026-11-27");
    expect(line).toContain("until 2026-12-15");
    expect(line).toContain("never store rho config/state");
    expect(line).toContain("fix stale notes");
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

describe("the counters the agent keeps", () => {
  test("a nudge fires once the turn threshold is reached, not on every call", async () => {
    // The wiring side: the agent passes turnsSinceLast/minutesSinceLast and resets them when a line is shown.
    const counters = { turns: 0, at: Date.now() };
    const ask = (settings: { everyTurns: number; everyMinutes: number }) => {
      const line = nudgeLine({ turnsSinceLast: counters.turns, minutesSinceLast: (Date.now() - counters.at) / 60_000, settings });
      if (line) { counters.turns = 0; counters.at = Date.now(); }
      return line;
    };
    const settings = { everyTurns: 3, everyMinutes: 0 };
    const shown: (string | undefined)[] = [];
    for (let i = 0; i < 7; i++) { counters.turns++; shown.push(ask(settings)); }
    // Fires at turns 3 and 6, not at 1, 2, 4, 5, 7.
    expect(shown.map((s) => s !== undefined)).toEqual([false, false, true, false, false, true, false]);
  });
});
