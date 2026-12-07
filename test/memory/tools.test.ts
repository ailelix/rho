import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tierOf } from "../../src/approval/policy.ts";
import { ensureFiles, memoryPaths, type MemoryLimits } from "../../src/memory/files.ts";
import { createNoteIndex, notesDir } from "../../src/memory/notes.ts";
import { createSnapshots } from "../../src/memory/snapshot.ts";
import { memorySearchTool, memoryStatusTool } from "../../src/memory/tools.ts";

type Executable = { execute(id: string, args: unknown, ctx?: unknown, a?: unknown, b?: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
const run = (tool: unknown, args: unknown) => (tool as Executable).execute("1", args, undefined, undefined, undefined);

let root: string;
let paths: ReturnType<typeof memoryPaths>;
let nDir: string;
const limits: MemoryLimits = { memoryBytes: 200, userBytes: 100 };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rho-mtools-"));
  const agent = join(root, "agent");
  paths = memoryPaths(agent);
  nDir = notesDir(agent);
  mkdirSync(nDir, { recursive: true });
  ensureFiles(paths);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("tiers", () => {
  test("both memory tools are read tier", () => {
    expect(tierOf({ tool: "memory_search", input: {} })).toBe("read");
    expect(tierOf({ tool: "memory_status", input: {} })).toBe("read");
  });
});

describe("memory_search", () => {
  test("its description says when to call it, not only what it does", () => {
    const d = (memorySearchTool({ index: createNoteIndex(nDir) }) as { description: string }).description;
    expect(d).toContain("before answering");
    expect(d).toContain("before creating a note");
  });

  test("memory_search lists notes before conversations", async () => {
    writeFileSync(join(nDir, "nas.md"), "---\nkeywords: [NAS, 部署]\n---\n# NAS\n(2026-11-02) 22G VRAM\n");
    writeFileSync(join(nDir, "homelab.md"), "---\nkeywords: [homelab]\n---\n# Homelab\nSee [[nas]]\n");
    const dir = join(root, "sessions", "discord");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2026-11-20T09-00-00.jsonl"), `${JSON.stringify({ type: "message", timestamp: "2026-11-20T09:00:01Z", message: { role: "user", content: "部署失败" } })}\n`);
    const index = createNoteIndex(nDir);
    const tool = memorySearchTool({ index, sessions: { root } });
    const hit = await run(tool, { query: "部署" });
    const text = hit.content[0]!.text;
    expect(text).toContain("## Notes");
    expect(text).toContain("## Past conversations");
    expect(text.indexOf("## Notes")).toBeLessThan(text.indexOf("## Past conversations"));
    expect(text).toContain("### nas (");
    expect(text).toContain("linked from: homelab");
    expect(text).toContain("部署失败");

    const miss = await run(tool, { query: "nothinglikethis" });
    expect(miss.content[0]!.text).toBe('Nothing in notes or past sessions matches "nothinglikethis".');
  });

  test("memory_search with sessions omitted searches notes only", async () => {
    writeFileSync(join(nDir, "nas.md"), "---\nkeywords: [NAS]\n---\n# NAS\n2080Ti\n");
    const dir = join(root, "sessions", "discord");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "2026-11-20T09-00-00.jsonl"), `${JSON.stringify({ type: "message", timestamp: "2026-11-20T09:00:01Z", message: { role: "user", content: "2080Ti chat" } })}\n`);
    const index = createNoteIndex(nDir);
    const tool = memorySearchTool({ index });
    const out = (await run(tool, { query: "2080Ti" })).content[0]!.text;
    expect(out).toContain("## Notes");
    expect(out).not.toContain("## Past conversations");
    expect(out).not.toContain("2080Ti chat");
  });
});

describe("memory_status", () => {
  test("reports each file's bytes and cap, note count, and shows the snapshot", async () => {
    writeFileSync(paths.memory, "x".repeat(50));
    writeFileSync(paths.user, "y".repeat(150));   // over the user cap of 100
    writeFileSync(join(nDir, "nas.md"), "---\nkeywords: [nas]\n---\n# NAS\n22G\n");
    const snap = createSnapshots({ paths, limits, notesDir: nDir, now: () => new Date("2026-11-20T09:00:00Z"), log: { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} } });
    const index = createNoteIndex(nDir);
    const tool = memoryStatusTool(snap, { paths, limits, notes: { index, dir: nDir, noteBytes: 2048 } });
    const out = (await run(tool, {})).content[0]!.text;
    expect(out).toContain("MEMORY.md: 50 of 200 bytes (within its cap)");
    expect(out).toContain("USER.md: 150 of 100 bytes (OVER THE CAP)");
    expect(out).toContain(`Notes: 1 in ${nDir} (each up to 2048 bytes)`);
    expect(out).toContain("<memory>");
    expect(out).toContain("Snapshot taken at 2026-11-20T09:00:00.000Z (start)");
  });
});
