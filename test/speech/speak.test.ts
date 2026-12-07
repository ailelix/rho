import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Server } from "bun";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Outgoing } from "../../src/gateway/platform.ts";
import type { TtsConfig } from "../../src/speech/config.ts";
import { speakTool } from "../../src/speech/speak.ts";

let dir: string;
let server: Server<undefined> | null = null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-speak-"));
});

afterEach(() => {
  server?.stop(true);
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

function fakeOut(attachImpl: (path: string, caption?: string) => Promise<void> = async () => {}): Outgoing {
  return {
    reply: async () => {},
    typing: async () => {},
    progress: async () => {},
    finishProgress: async () => {},
    ack: async () => {},
    attach: attachImpl,
    approval: async () => ({ settle: async () => {} }),
  };
}

function serveAudio(bytes: Uint8Array, status = 200): { baseUrl: string; requests: () => number } {
  let count = 0;
  server = Bun.serve({
    port: 0,
    fetch() {
      count++;
      if (status !== 200) return new Response("bad", { status });
      return new Response(new Uint8Array(bytes));
    },
  });
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, requests: () => count };
}

function ttsConfig(baseUrl: string, maxChars = 2000): TtsConfig {
  return {
    provider: "openai",
    baseUrl,
    model: "indextts-2",
    voice: "felix",
    extra: {},
    timeoutMs: 5000,
    maxChars,
  };
}

describe("speak tool", () => {
  test("speak writes an ogg and attaches it", async () => {
    const audioBytes = new Uint8Array([79, 103, 103, 83, 1, 2]);
    const srv = serveAudio(audioBytes);
    const outbox = join(dir, "outbox");
    const attached: { path: string; caption?: string }[] = [];
    const tool = speakTool({
      tts: ttsConfig(srv.baseUrl),
      outbox,
      out: fakeOut(async (path, caption) => { attached.push({ path, caption }); }),
      now: () => new Date(2026, 11, 7, 9, 5, 3),
    });

    const res = await tool.execute("call-1", { text: "你好世界" }, undefined, undefined, {} as never);
    expect(res.isError).toBeUndefined();
    expect(res.content[0]).toEqual({ type: "text", text: "Spoke 4 characters." });
    expect(attached).toHaveLength(1);
    expect(attached[0]!.path).toBe(join(outbox, "speech-20261207-090503.ogg"));
    expect(new Uint8Array(readFileSync(attached[0]!.path))).toEqual(audioBytes);
  });

  test("speak refuses over max_chars without calling the TTS server", async () => {
    const srv = serveAudio(new Uint8Array([1]));
    const tool = speakTool({
      tts: ttsConfig(srv.baseUrl, 2000),
      outbox: join(dir, "outbox"),
      out: fakeOut(),
    });

    const res = await tool.execute("call-2", { text: "a".repeat(2001) }, undefined, undefined, {} as never);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("2000");
    expect(srv.requests()).toBe(0);
  });

  test("speak reports attach failure as an error result", async () => {
    const srv = serveAudio(new Uint8Array([1, 2]));
    const tool = speakTool({
      tts: ttsConfig(srv.baseUrl),
      outbox: join(dir, "outbox"),
      out: fakeOut(async () => { throw new Error("channel is gone"); }),
    });

    const res = await tool.execute("call-3", { text: "hi" }, undefined, undefined, {} as never);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("channel is gone");
  });

  test("speak reports synthesize failure as an error result", async () => {
    const srv = serveAudio(new Uint8Array(), 502);
    let attached = false;
    const tool = speakTool({
      tts: ttsConfig(srv.baseUrl),
      outbox: join(dir, "outbox"),
      out: fakeOut(async () => { attached = true; }),
    });

    const res = await tool.execute("call-4", { text: "hi" }, undefined, undefined, {} as never);
    expect(res.isError).toBe(true);
    expect((res.content[0] as { text: string }).text).toContain("502");
    expect(attached).toBe(false);
  });
});
