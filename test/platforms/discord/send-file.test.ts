import { beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outgoing } from "../../../src/gateway/platform.ts";
import { sendFileTool } from "../../../src/platforms/discord/send-file.ts";

let ws: string;
let calls: Array<[string, string | undefined]>;
const out = { attach: async (p: string, c?: string) => { calls.push([p, c]); } } as unknown as Outgoing;
const run = (path: string, caption?: string) =>
  sendFileTool(ws, out).execute("id", { path, caption }, undefined, undefined, undefined as never);
const text = (r: Awaited<ReturnType<typeof run>>) => (r.content[0] as { text: string }).text;

beforeEach(() => { ws = mkdtempSync(join(tmpdir(), "rho-sf-")); calls = []; });

describe("send_file", () => {
  test("is named send_file", () => { expect(sendFileTool(ws, out).name).toBe("send_file"); });
  test("path outside the workspace is a tool error", async () => {
    const r = await run("/etc/hostname");
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
  test("a symlink escaping the workspace is a tool error", async () => {
    const outside = mkdtempSync(join(tmpdir(), "rho-out-"));
    writeFileSync(join(outside, "s.txt"), "x");
    symlinkSync(join(outside, "s.txt"), join(ws, "link.txt"));
    const r = await run("link.txt");
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
  test("missing file is a tool error", async () => {
    const r = await run("nope.txt");
    expect(r.isError).toBe(true);
  });
  test("file over 10 MB is not attached and the text names the path", async () => {
    const p = join(ws, "big.bin");
    writeFileSync(p, Buffer.alloc(10 * 1024 * 1024 + 1));
    const r = await run("big.bin");
    expect(r.isError).toBeFalsy();
    expect(calls).toHaveLength(0);
    expect(text(r)).toContain(p);
  });
  test("otherwise attaches with the caption", async () => {
    writeFileSync(join(ws, "a.txt"), "hi");
    const r = await run("a.txt", "here");
    expect(r.isError).toBeFalsy();
    expect(calls).toEqual([[join(ws, "a.txt"), "here"]]);
  });
});
