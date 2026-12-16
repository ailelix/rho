import { describe, expect, test } from "bun:test";
import { pausableTimer } from "../../src/utils/pausable-timer.ts";

function fakeClock() {
  let t = 1_000;
  const live: { fn: () => void; ms: number; cancelled: boolean; fired: boolean }[] = [];
  return {
    now: () => t,
    advance: (ms: number) => { t += ms; },
    after: (fn: () => void, ms: number) => {
      const entry = {
        fn: () => { entry.fired = true; fn(); },
        ms,
        cancelled: false,
        fired: false,
      };
      live.push(entry);
      return () => { entry.cancelled = true; };
    },
    active: () => live.filter((e) => !e.cancelled && !e.fired),
  };
}

describe("pausableTimer", () => {
  test("fires after ms with no pause", () => {
    const c = fakeClock();
    let fired = 0;
    pausableTimer(c, 1_000, () => { fired++; });
    expect(c.active().map((t) => t.ms)).toEqual([1_000]);
    c.active()[0]!.fn();
    expect(fired).toBe(1);
    expect(c.active()).toEqual([]);
  });

  test("pause cancels the pending timer and resume re-arms it with remaining time", () => {
    const c = fakeClock();
    let fired = 0;
    const timer = pausableTimer(c, 1_000, () => { fired++; });
    c.advance(400);
    timer.pause();
    expect(c.active()).toEqual([]);
    c.advance(5_000);
    timer.resume();
    expect(c.active().map((t) => t.ms)).toEqual([600]);
    c.active()[0]!.fn();
    expect(fired).toBe(1);
  });

  test("nested pauses stay paused until the matching number of resumes", () => {
    const c = fakeClock();
    let fired = 0;
    const timer = pausableTimer(c, 1_000, () => { fired++; });
    c.advance(250);
    timer.pause();
    timer.pause();
    c.advance(1_000);
    timer.resume();
    expect(c.active()).toEqual([]);
    timer.resume();
    expect(c.active().map((t) => t.ms)).toEqual([750]);
    c.active()[0]!.fn();
    expect(fired).toBe(1);
  });

  test("cancel while paused prevents a later resume from arming", () => {
    const c = fakeClock();
    let fired = 0;
    const timer = pausableTimer(c, 1_000, () => { fired++; });
    timer.pause();
    expect(c.active()).toEqual([]);
    timer.cancel();
    timer.resume();
    expect(c.active()).toEqual([]);
    expect(fired).toBe(0);
  });

  test("pause or resume after firing does nothing, and an unmatched resume does nothing", () => {
    const c = fakeClock();
    let fired = 0;
    const timer = pausableTimer(c, 1_000, () => { fired++; });
    timer.resume();
    expect(c.active().map((t) => t.ms)).toEqual([1_000]);
    c.active()[0]!.fn();
    expect(fired).toBe(1);
    timer.pause();
    timer.resume();
    expect(c.active()).toEqual([]);
  });
});
