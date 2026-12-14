import { describe, expect, test } from "bun:test";
import { appliedNotice, capPercent, coreFiles, sameItem } from "../../web/src/lib/memory-page.ts";

describe("Memory page helpers", () => {
  test("coreFiles lists memory files only when memory is enabled", () => {
    expect(coreFiles(true)).toEqual(["memory", "user", "soul"]);
    expect(coreFiles(false)).toEqual(["soul"]);
  });

  test("capPercent rounds usage, allows over-cap values and handles a zero cap", () => {
    expect(capPercent(2540, 4096)).toBe(62);
    expect(capPercent(5000, 4096)).toBe(122);
    expect(capPercent(1, 0)).toBe(0);
  });

  test("appliedNotice selects the empty or counted save message", () => {
    expect(appliedNotice(0)).toEqual({ key: "app.memory.savedNoSessions", params: { n: 0 } });
    expect(appliedNotice(2)).toEqual({ key: "app.memory.savedApplied", params: { n: 2 } });
  });

  test("sameItem compares item identity, including null selections", () => {
    expect(sameItem(null, null)).toBe(true);
    expect(sameItem(null, { kind: "file", name: "memory" })).toBe(false);
    expect(sameItem({ kind: "file", name: "memory" }, { kind: "file", name: "memory" })).toBe(true);
    expect(sameItem({ kind: "file", name: "memory" }, { kind: "file", name: "user" })).toBe(false);
    expect(sameItem({ kind: "note", slug: "rho" }, { kind: "note", slug: "rho" })).toBe(true);
    expect(sameItem({ kind: "note", slug: "rho" }, { kind: "note", slug: "other" })).toBe(false);
  });
});
