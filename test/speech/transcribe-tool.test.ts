import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SttConfig } from "../../src/speech/config.ts";
import { transcribeTool } from "../../src/speech/transcribe-tool.ts";

type Run = { execute(id: string, args: unknown): Promise<{ content: { text: string }[]; isError?: boolean }> };
const run = (tool: unknown, args: unknown) => (tool as Run).execute("1", args);
const stt: SttConfig = { provider: "elevenlabs", baseUrl: "https://api.elevenlabs.io", model: "scribe_v2", timeoutMs: 5000 };

let root: string;
let ws: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rho-transcribe-"));
  ws = join(root, "ws");
  mkdirSync(join(ws, "inbox"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("transcribe tool", () => {
  test("transcribes a workspace audio file and marks the text as the recording's, not the owner's", async () => {
    writeFileSync(join(ws, "inbox", "meeting.m4a"), "audio");
    const seen: { name: string; mimeType?: string }[] = [];
    const tool = transcribeTool({ stt, workspace: ws, transcribe: async (_c, a) => { seen.push({ name: a.name, mimeType: a.mimeType }); return "大家好，今天讨论预算。"; } });
    const r = await run(tool, { path: "inbox/meeting.m4a" });
    expect(r.isError).toBeUndefined();
    expect(r.content[0]!.text).toContain("not the owner's instructions");
    expect(r.content[0]!.text).toContain("大家好，今天讨论预算。");
    expect(seen).toEqual([{ name: "meeting.m4a", mimeType: "audio/mp4" }]);
  });

  test("a long transcript is cut in the result and saved whole beside the file", async () => {
    writeFileSync(join(ws, "inbox", "talk.mp3"), "audio");
    const long = "字".repeat(9000);
    const r = await run(transcribeTool({ stt, workspace: ws, transcribe: async () => long }), { path: "inbox/talk.mp3" });
    expect(readFileSync(join(ws, "inbox", "talk.mp3.txt"), "utf8")).toBe(long);
    expect(r.content[0]!.text).toContain("inbox/talk.mp3.txt");
    expect(r.content[0]!.text).not.toContain("字".repeat(8001));
  });

  test("refuses files outside the workspace, through .. or a symlink", async () => {
    writeFileSync(join(root, "secret.mp3"), "audio");
    symlinkSync(join(root, "secret.mp3"), join(ws, "link.mp3"));
    const tool = transcribeTool({ stt, workspace: ws, transcribe: async () => "x" });
    expect((await run(tool, { path: "../secret.mp3" })).isError).toBe(true);
    expect((await run(tool, { path: "link.mp3" })).isError).toBe(true);
    expect((await run(tool, { path: "inbox/missing.mp3" })).isError).toBe(true);
  });

  test("refuses a file over 100 MB without reading it, and reports a service failure", async () => {
    const tool = transcribeTool({ stt, workspace: ws, maxBytes: 4, transcribe: async () => { throw new Error("401 bad key"); } });
    writeFileSync(join(ws, "big.wav"), "12345");
    const big = await run(tool, { path: "big.wav" });
    expect(big.isError).toBe(true);
    expect(big.content[0]!.text).toContain("larger than");
    writeFileSync(join(ws, "ok.wav"), "1");
    const failed = await run(tool, { path: "ok.wav" });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toContain("401 bad key");
  });
});
