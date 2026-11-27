import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tierOf } from "../../src/approval/policy.ts";
import { ensureFiles, memoryPaths, type MemoryLimits } from "../../src/memory/files.ts";
import { createSnapshots } from "../../src/memory/snapshot.ts";
import { memoryStatusTool, recallTool } from "../../src/memory/tools.ts";

type Executable = { execute(id: string, args: unknown, ctx?: unknown, a?: unknown, b?: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
const run = (tool: unknown, args: unknown) => (tool as Executable).execute("1", args, undefined, undefined, undefined);

let root: string;
let paths: ReturnType<typeof memoryPaths>;
const limits: MemoryLimits = { memoryBytes: 200, userBytes: 100 };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rho-mtools-"));
  paths = memoryPaths(join(root, "agent"));
  ensureFiles(paths);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("tiers", () => {
  test("both memory tools are read tier", () => {
    expect(tierOf({ tool: "memory_recall", input: {} })).toBe("read");
    expect(tierOf({ tool: "memory_status", input: {} })).toBe("read");
  });
});

describe("memory_recall", () => {
  test("returns the hits it finds, and says so when there are none", async () => {
    const dir = join(root, "sessions", "discord");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2026-11-20T09-00-00.jsonl"), `${JSON.stringify({ type: "message", timestamp: "2026-11-20T09:00:01Z", message: { role: "user", content: "部署失败" } })}\n`);
    const tool = recallTool({ root });
    const hit = await run(tool, { query: "部署" });
    expect(hit.content[0]!.text).toContain("部署失败");
    expect(hit.content[0]!.text).toContain("owner");
    const miss = await run(tool, { query: "nothinglikethis" });
    expect(miss.content[0]!.text).toContain("Nothing in past sessions");
  });
});

describe("memory_status", () => {
  test("reports each file's bytes and cap, and shows the snapshot", async () => {
    writeFileSync(paths.memory, "x".repeat(50));
    writeFileSync(paths.user, "y".repeat(150));   // over the user cap of 100
    const snap = createSnapshots({ paths, limits, now: () => new Date("2026-11-20T09:00:00Z"), log: { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} } });
    const tool = memoryStatusTool(snap, { paths, limits });
    const out = (await run(tool, {})).content[0]!.text;
    expect(out).toContain("MEMORY.md: 50 of 200 bytes (within its cap)");
    expect(out).toContain("USER.md: 150 of 100 bytes (OVER THE CAP)");
    expect(out).toContain("<memory>");
    expect(out).toContain("Snapshot taken at 2026-11-20T09:00:00.000Z (start)");
  });
});
