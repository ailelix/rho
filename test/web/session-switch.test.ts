import { describe, expect, test } from "bun:test";
import {
  IDLE,
  activeSessionId,
  isTimedOut,
  onHistoryFrame,
  resetSwitch,
  showLoadingLine,
  startSwitch,
} from "../../web/src/lib/session-switch.ts";

describe("session-switch", () => {
  test("a switch is pending until its history frame", () => {
    const s = startSwitch(IDLE, "a", 100);
    expect(s).toEqual({ target: "a", outstanding: 1, startedAt: 100 });
    expect(onHistoryFrame(s)).toEqual(IDLE);
  });

  test("a second click retargets and waits for both frames", () => {
    const s1 = startSwitch(IDLE, "a", 100);
    const s2 = startSwitch(s1, "b", 120);
    expect(s2).toEqual({ target: "b", outstanding: 2, startedAt: 120 });

    const afterFirst = onHistoryFrame(s2);
    expect(afterFirst).toEqual({ target: "b", outstanding: 1, startedAt: 120 });
    expect(onHistoryFrame(afterFirst)).toEqual(IDLE);
  });

  test("a stray history frame while idle stays idle", () => {
    expect(onHistoryFrame(IDLE)).toEqual(IDLE);
  });

  test("the clicked session is shown active while pending", () => {
    const sessions = [
      { id: "a", attachedHere: true },
      { id: "b", attachedHere: false },
    ];
    expect(activeSessionId(IDLE, sessions)).toBe("a");
    expect(activeSessionId(startSwitch(IDLE, "b", 0), sessions)).toBe("b");
    expect(activeSessionId(startSwitch(IDLE, "new", 0), sessions)).toBeUndefined();
  });

  test("the loading line waits 150 ms", () => {
    const s = startSwitch(IDLE, "a", 0);
    expect(showLoadingLine(s, 149)).toBe(false);
    expect(showLoadingLine(s, 150)).toBe(true);
    expect(showLoadingLine(IDLE, 1000)).toBe(false);
  });

  test("close or welcome clears a pending switch", () => {
    const sessions = [
      { id: "a", attachedHere: true },
      { id: "b", attachedHere: false },
    ];
    const s2 = startSwitch(startSwitch(IDLE, "a", 0), "b", 10);
    expect(s2.outstanding).toBe(2);
    const cleared = resetSwitch();
    expect(cleared).toEqual(IDLE);
    expect(activeSessionId(cleared, sessions)).toBe("a");
  });

  test("a switch times out after 10 s", () => {
    const s = startSwitch(IDLE, "a", 0);
    expect(isTimedOut(s, 9_999)).toBe(false);
    expect(isTimedOut(s, 10_000)).toBe(true);
    expect(isTimedOut(IDLE, 20_000)).toBe(false);
  });
});
