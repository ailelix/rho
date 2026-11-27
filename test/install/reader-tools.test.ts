import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readerTools } from "../../src/install/reader-tools.ts";

let root: string;
let staging: string;
let outside: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rho-reader-"));
  staging = join(root, "staging");
  outside = join(root, "outside");
  mkdirSync(join(staging, "sub"), { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(staging, "SKILL.md"), "hello world\nline two");
  writeFileSync(join(staging, "sub", "note.txt"), "needle inside sub");
  writeFileSync(join(outside, "secret.txt"), "TOP SECRET VALUE");
  symlinkSync(join(outside, "secret.txt"), join(staging, "link-file"));
  symlinkSync(outside, join(staging, "link-dir"));
});

afterAll(() => { rmSync(root, { recursive: true, force: true }); });

const textOf = (res: { content: { type: string; text?: string }[] }) => res.content.map((c) => c.text ?? "").join("\n");
const execTool = <T extends { execute: (...a: any[]) => Promise<{ content: { type: string; text?: string }[] }> }>(tool: T, id: string, args: unknown) =>
  tool.execute(id, args, undefined, undefined, undefined);

describe("readerTools", () => {
  test("read, ls, grep, and find inspect staged files and skip symlinks", async () => {
    const tools = Object.fromEntries(readerTools(staging).map((t) => [t.name, t]));
    expect(textOf(await execTool(tools.read!, "1", { path: "SKILL.md" }))).toContain("hello world");
    expect(textOf(await execTool(tools.ls!, "2", {}))).toContain("sub/");
    expect(textOf(await execTool(tools.grep!, "3", { pattern: "needle" }))).toContain("sub/note.txt:1:needle inside sub");
    expect(textOf(await execTool(tools.grep!, "4", { pattern: "TOP SECRET" }))).toBe("no matches");
    expect(textOf(await execTool(tools.find!, "5", { pattern: "*.txt" }))).toBe("sub/note.txt");
  });

  test("refuses .. escapes and symlink escapes across every tool", async () => {
    const tools = Object.fromEntries(readerTools(staging).map((t) => [t.name, t]));
    for (const bad of ["../outside/secret.txt", outside, "link-file", "link-dir/secret.txt"]) {
      expect(textOf(await execTool(tools.read!, "r", { path: bad }))).toContain("outside the staging directory");
      expect(textOf(await execTool(tools.ls!, "l", { path: bad }))).toContain("outside the staging directory");
      expect(textOf(await execTool(tools.grep!, "g", { pattern: "x", path: bad }))).toContain("outside the staging directory");
      expect(textOf(await execTool(tools.find!, "f", { pattern: "*", path: bad }))).toContain("outside the staging directory");
    }
  });

  test("find enforces pattern length and step budget", async () => {
    const budget = readerTools(staging, 5).find((t) => t.name === "find")!;
    expect(textOf(await execTool(budget, "1", { pattern: "a".repeat(256) }))).toContain("longer than 255");
    expect(textOf(await execTool(budget, "2", { pattern: "*a*b*c*" }))).toContain("search too large");
  });

  test("read caps huge files at 200_000 bytes", async () => {
    writeFileSync(join(staging, "big.txt"), "x".repeat(205_000));
    const read = readerTools(staging).find((t) => t.name === "read")!;
    const out = textOf(await execTool(read, "1", { path: "big.txt" }));
    expect(out).toContain("[cut at 200000 bytes]");
    rmSync(join(staging, "big.txt"), { force: true });
  });
});
