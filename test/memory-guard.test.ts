import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryPaths, type MemoryLimits } from "../src/memory/files.ts";
import { memoryCapDenial } from "../src/memory/guard.ts";

let dir: string;
let paths: ReturnType<typeof memoryPaths>;
const limits: MemoryLimits = { memoryBytes: 100, userBytes: 50 };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-guard-")); paths = memoryPaths(dir); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const write = (path: string, content: string) => ({ tool: "write", input: { path, content } });

describe("memoryCapDenial", () => {
  test("a write that fits passes to approval untouched", () => {
    expect(memoryCapDenial(write(paths.memory, "x".repeat(100)), { paths, limits })).toBeUndefined();
  });

  test("a write that would not fit is refused, naming the cap", () => {
    const r = memoryCapDenial(write(paths.memory, "x".repeat(101)), { paths, limits })!;
    expect(r.allow).toBe(false);
    expect(r.allow === false && r.why).toContain("101 bytes");
    expect(r.allow === false && r.why).toContain("cap of 100");
    expect(r.allow === false && r.why).toContain("Condense");
  });

  test("each file has its own cap", () => {
    expect(memoryCapDenial(write(paths.user, "x".repeat(51)), { paths, limits })).toBeDefined();
    expect(memoryCapDenial(write(paths.user, "x".repeat(50)), { paths, limits })).toBeUndefined();
  });

  test("Chinese counts in bytes, not characters", () => {
    // 40 Chinese characters are 120 bytes: over a 100-byte cap.
    expect(memoryCapDenial(write(paths.memory, "记".repeat(40)), { paths, limits })).toBeDefined();
  });

  test("anything that is not a write to a memory file is left alone", () => {
    expect(memoryCapDenial(write(join(dir, "notes.md"), "x".repeat(10_000)), { paths, limits })).toBeUndefined();
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, old: "a", new: "b" } }, { paths, limits })).toBeUndefined();
    expect(memoryCapDenial({ tool: "bash", input: { command: `echo big > ${paths.memory}` } }, { paths, limits })).toBeUndefined();
    expect(memoryCapDenial(write(paths.memory, ""), { paths, limits })).toBeUndefined();
  });
});
