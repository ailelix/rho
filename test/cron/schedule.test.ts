import { describe, expect, test } from "bun:test";
import { ConfigError } from "../../src/config/load.ts";
import { isDue, nextAfter, nextOccurrence, parseCron, parseOnce, type Schedule } from "../../src/cron/schedule.ts";

const at = (iso: string) => new Date(iso);
const local = (d: Date, tz: string) =>
  new Intl.DateTimeFormat("en-GB", { timeZone: tz, dateStyle: "short", timeStyle: "short" }).format(d);

describe("parseCron", () => {
  test("the forms the spec names", () => {
    expect(parseCron("*/15 * * * *")).toBe("*/15 * * * *");
    expect(parseCron("0,30 9-17 * * 1-5")).toBe("0,30 9-17 * * 1-5");
    expect(parseCron("0 9 1 * *")).toBe("0 9 1 * *");
  });
  test("a wrong field count names what is expected", () => {
    expect(() => parseCron("0 0 0 0")).toThrow(/expected five fields/);
    expect(() => parseCron("0 0 0 0 0 0")).toThrow(/expected five fields/);
  });
  test("an out-of-range value names the field", () => {
    expect(() => parseCron("60 * * * *")).toThrow(/minute field/);
    expect(() => parseCron("* 24 * * *")).toThrow(/hour field/);
    expect(() => parseCron("* * 0 * *")).toThrow(/day of month field/);
    expect(() => parseCron("* * * 13 *")).toThrow(/month field/);
    expect(() => parseCron("* * * * 7")).toThrow(/day of week field/);
  });
  test("a reversed range names the field", () => {
    expect(() => parseCron("10-5 * * * *")).toThrow(/runs backwards/);
  });
  test("a step of zero is refused", () => {
    expect(() => parseCron("*/0 * * * *")).toThrow(/at least 1/);
  });
  test("nonsense in a field is refused", () => {
    expect(() => parseCron("a * * * *")).toThrow(ConfigError);
  });
});

describe("nextOccurrence", () => {
  test("every 15 minutes from 10:07 is 10:15", () => {
    const n = nextOccurrence({ kind: "cron", expr: "*/15 * * * *" }, "UTC", at("2026-11-20T10:07:00Z"))!;
    expect(n.toISOString()).toBe("2026-11-20T10:15:00.000Z");
  });
  test("a daily 09:00 in Asia/Shanghai from 00:30Z is 01:00Z", () => {
    const n = nextOccurrence({ kind: "cron", expr: "0 9 * * *" }, "Asia/Shanghai", at("2026-11-20T00:30:00Z"))!;
    expect(n.toISOString()).toBe("2026-11-20T01:00:00.000Z");
    expect(local(n, "Asia/Shanghai")).toContain("09:00");
  });
  test("weekdays only: a Saturday run lands on Monday", () => {
    // 2026-11-21 is a Saturday.
    const n = nextOccurrence({ kind: "cron", expr: "0 9 * * 1-5" }, "UTC", at("2026-11-21T10:00:00Z"))!;
    expect(n.toISOString()).toBe("2026-11-23T09:00:00.000Z");
  });
  test("day-of-month and day-of-week are an OR when both are set", () => {
    // The 1st, or any Monday.
    const n = nextOccurrence({ kind: "cron", expr: "0 9 1 * 1" }, "UTC", at("2026-11-20T10:00:00Z"))!;
    expect(n.toISOString()).toBe("2026-11-23T09:00:00.000Z");  // Monday the 23rd
  });
  test("a spring-forward gap is skipped, not shifted", () => {
    // Europe/London skips 01:00-02:00 on 2027-03-28.
    const n = nextOccurrence({ kind: "cron", expr: "30 1 * * *" }, "Europe/London", at("2027-03-28T00:00:00Z"))!;
    expect(local(n, "Europe/London")).toContain("29/03/2027");
    // A 02:30 entry on that day does exist (BST) and lands the same day.
    const later = nextOccurrence({ kind: "cron", expr: "30 2 * * *" }, "Europe/London", at("2027-03-28T00:00:00Z"))!;
    expect(local(later, "Europe/London")).toContain("28/03/2027");
  });
  test("a repeated hour fires once for that wall time", () => {
    // Europe/London repeats 01:00-02:00 on 2027-10-31.
    const n = nextOccurrence({ kind: "cron", expr: "30 1 * * *" }, "Europe/London", at("2027-10-30T12:00:00Z"))!;
    const next = nextOccurrence({ kind: "cron", expr: "30 1 * * *" }, "Europe/London", n)!;
    expect(local(n, "Europe/London")).toContain("31/10/2027");
    expect(local(next, "Europe/London")).toContain("01/11/2027");
  });
  test("30 February never arrives", () => {
    expect(nextOccurrence({ kind: "cron", expr: "0 9 30 2 *" }, "UTC", at("2026-01-01T00:00:00Z"))).toBeUndefined();
  });
  test("a one-off returns its own time", () => {
    const s: Schedule = { kind: "once", at: at("2026-11-20T09:00:00Z") };
    expect(nextOccurrence(s, "UTC", at("2026-11-19T00:00:00Z"))).toEqual(s.at);
    expect(nextOccurrence(s, "UTC", at("2026-11-21T00:00:00Z"))).toEqual(s.at);
  });
});

describe("parseOnce", () => {
  test("wall time in the zone", () => {
    expect(parseOnce("2026-11-20 09:00", "Asia/Shanghai", at("2026-11-19T00:00:00Z")).toISOString())
      .toBe("2026-11-20T01:00:00.000Z");
  });
  test("an ISO instant with an offset is taken as written", () => {
    expect(parseOnce("2026-11-20T09:00:00+08:00", "UTC", at("2026-11-19T00:00:00Z")).toISOString())
      .toBe("2026-11-20T01:00:00.000Z");
    expect(parseOnce("2026-11-20T01:00:00Z", "Asia/Shanghai", at("2026-11-19T00:00:00Z")).toISOString())
      .toBe("2026-11-20T01:00:00.000Z");
  });
  test("a wall time inside a DST gap is refused, naming the zone", () => {
    expect(() => parseOnce("2027-03-28 01:30", "Europe/London", at("2027-03-01T00:00:00Z")))
      .toThrow(/does not exist in Europe\/London/);
  });
  test("nonsense is refused", () => {
    expect(() => parseOnce("tomorrow", "UTC", at("2026-11-19T00:00:00Z"))).toThrow(/not a time I understand/);
    expect(() => parseOnce("2026-13-40 99:99", "UTC", at("2026-11-19T00:00:00Z"))).toThrow(ConfigError);
  });
});

describe("isDue and nextAfter", () => {
  test("due at exactly the time, not a millisecond before", () => {
    const t = at("2026-11-20T10:00:00Z");
    expect(isDue(t, t)).toBe(true);
    expect(isDue(t, new Date(t.getTime() - 1))).toBe(false);
    expect(isDue(t, new Date(t.getTime() + 1))).toBe(true);
  });
  test("a missed one-off keeps its time, so it still fires", () => {
    const s: Schedule = { kind: "once", at: at("2026-11-19T09:00:00Z") };
    const now = at("2026-11-20T09:00:00Z");
    expect(nextAfter(s, "UTC", now)).toEqual(s.at);
    expect(isDue(nextAfter(s, "UTC", now)!, now)).toBe(true);
  });
  test("a repeating entry skips forward past a long outage", () => {
    const s: Schedule = { kind: "cron", expr: "0 9 * * *" };
    const now = at("2026-11-25T12:00:00Z");
    const next = nextAfter(s, "UTC", now)!;
    expect(next.toISOString()).toBe("2026-11-26T09:00:00.000Z");
    expect(isDue(next, now)).toBe(false);
  });
});
