import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bytesOf, cap, ensureFiles, fits, memoryPaths, nameOf, readMemory, type MemoryLimits } from "../../src/memory/files.ts";

let dir: string;
const limits: MemoryLimits = { memoryBytes: 1000, userBytes: 500 };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-mem-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("paths", () => {
  test("both files live under the agent dir", () => {
    const p = memoryPaths("/a/agent");
    expect(p.memory).toBe("/a/agent/MEMORY.md");
    expect(p.user).toBe("/a/agent/USER.md");
    expect(nameOf(p.memory, p)).toBe("memory");
    expect(nameOf(p.user, p)).toBe("user");
    expect(nameOf("/a/agent/other.md", p)).toBeUndefined();
  });
});

describe("ensureFiles", () => {
  test("creates both with a header and never overwrites", () => {
    const p = memoryPaths(join(dir, "agent"));
    ensureFiles(p);
    expect(readFileSync(p.memory, "utf8")).toContain("rho's notes");
    expect(readFileSync(p.memory, "utf8")).toContain("until 2026-12-15");
    expect(readFileSync(p.user, "utf8")).toContain("knows about the user");
    expect(readFileSync(p.user, "utf8")).toContain("until 2026-12-15");
    writeFileSync(p.memory, "my own notes\n");
    ensureFiles(p);
    expect(readFileSync(p.memory, "utf8")).toBe("my own notes\n");
  });
});

describe("readMemory", () => {
  test("missing files read as empty and are not over", () => {
    const r = readMemory(memoryPaths(dir), limits);
    expect(r.text).toEqual({ memory: "", user: "" });
    expect(r.over).toEqual([]);
    expect(r.errors).toEqual([]);
  });
  test("an over-cap file is reported and its text is whole", () => {
    const p = memoryPaths(dir);
    ensureFiles(p);
    const big = "x".repeat(1001);
    writeFileSync(p.memory, big);
    const r = readMemory(p, limits);
    expect(r.over).toEqual(["memory"]);
    expect(r.text.memory).toBe(big);
  });
});

describe("fits", () => {
  test("byte cap: ASCII passes where Chinese does not", () => {
    expect(fits("memory", "x".repeat(1000), limits)).toEqual({ ok: true });
    // 400 Chinese characters are 1200 bytes.
    const r = fits("memory", "记".repeat(400), limits);
    expect(r.ok).toBe(false);
    expect(r.ok === false && r.why).toContain("1200 bytes");
    expect(r.ok === false && r.why).toContain("cap of 1000");
    expect(r.ok === false && r.why).toContain("Condense");
  });
  test("the user file has its own cap", () => {
    expect(cap("user", limits)).toBe(500);
    expect(fits("user", "x".repeat(501), limits).ok).toBe(false);
  });
});

describe("bytesOf", () => {
  test("a missing file is 0", () => {
    expect(bytesOf(join(dir, "nope"))).toBe(0);
    writeFileSync(join(dir, "yes"), "abc");
    expect(bytesOf(join(dir, "yes"))).toBe(3);
  });
});
