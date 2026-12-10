import { describe, expect, test } from "bun:test";
import { SESSION_LIST_LIMIT, visibleSessions } from "../../web/src/lib/session-list.ts";

const items = (n: number, running: number[] = []) =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i}`, running: running.includes(i) }));
const ids = (xs: { id: string }[]) => xs.map((x) => x.id);

describe("visibleSessions", () => {
  test("the limit is 8", () => {
    expect(SESSION_LIST_LIMIT).toBe(8);
  });

  test("shows everything when there are no more than the limit", () => {
    const r = visibleSessions(items(5), { expanded: false, activeId: null });
    expect(r.shown.length).toBe(5);
    expect(r.hidden).toBe(0);
  });

  test("collapsed shows the first 8 and counts the rest", () => {
    const r = visibleSessions(items(20), { expanded: false, activeId: null });
    expect(ids(r.shown)).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7"]);
    expect(r.hidden).toBe(12);
  });

  test("the active session stays visible beyond the cut", () => {
    const r = visibleSessions(items(20), { expanded: false, activeId: "s14" });
    expect(ids(r.shown)).toEqual(["s0", "s1", "s2", "s3", "s4", "s5", "s6", "s7", "s14"]);
    expect(r.hidden).toBe(11);
  });

  test("running sessions stay visible beyond the cut", () => {
    const r = visibleSessions(items(20, [17]), { expanded: false, activeId: null });
    expect(ids(r.shown)).toContain("s17");
    expect(r.shown.length).toBe(9);
    expect(r.hidden).toBe(11);
  });

  test("takes activeSessionId's undefined (nothing active)", () => {
    const r = visibleSessions(items(20), { expanded: false, activeId: undefined });
    expect(r.shown.length).toBe(8);
  });

  test("expanded shows everything", () => {
    const r = visibleSessions(items(20), { expanded: true, activeId: "s3" });
    expect(r.shown.length).toBe(20);
    expect(r.hidden).toBe(0);
  });
});
