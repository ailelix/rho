import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ingestAttachments } from "../../../src/platforms/shared/attachments.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-att-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("ingestAttachments", () => {
  test("turns images into ImageContent, saves files to inbox, and notes skipped/failed items", async () => {
    const inbox = join(dir, "inbox");
    const res = await ingestAttachments(
      [
        { name: "pic.png", mimeType: "image/png", size: 4, fetch: async () => Buffer.from("PNG!") },
        { name: "doc.txt", mimeType: "text/plain", size: 5, fetch: async () => Buffer.from("hello") },
        { name: "huge.bin", size: 99_999_999, skipReason: "over Telegram's bot download limit", fetch: async () => Buffer.alloc(0) },
        { name: "broken.pdf", mimeType: "application/pdf", fetch: async () => { throw new Error("HTTP 500"); } },
      ],
      { inbox, imageLimit: 1024, now: () => new Date(2026, 10, 19, 8, 5, 9) },
    );

    expect(res.images).toEqual([{ type: "image", data: Buffer.from("PNG!").toString("base64"), mimeType: "image/png" }]);
    expect(res.saved).toBe(1);
    const savedPath = join(inbox, "20261119-080509-doc.txt");
    expect(readFileSync(savedPath, "utf8")).toBe("hello");
    expect(res.lines).toEqual([
      `[Attachment saved: ${savedPath}]`,
      "[Attachment could not be downloaded: huge.bin (over Telegram's bot download limit)]",
      "[Attachment could not be downloaded: broken.pdf]",
    ]);
  });

  test("voice item is transcribed after the saved line", async () => {
    const inbox = join(dir, "inbox");
    const calls: { name: string; mimeType?: string; bytes: Uint8Array }[] = [];
    const res = await ingestAttachments(
      [{ name: "voice.ogg", mimeType: "audio/ogg", voice: true, fetch: async () => Buffer.from("OGG!") }],
      {
        inbox,
        now: () => new Date(2026, 10, 19, 8, 5, 9),
        transcribe: async (audio) => {
          calls.push(audio);
          return "你好";
        },
      },
    );
    const savedPath = join(inbox, "20261119-080509-voice.ogg");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe("voice.ogg");
    expect(calls[0]!.mimeType).toBe("audio/ogg");
    expect(res.lines).toEqual([`[Attachment saved: ${savedPath}]`, "[Voice message] 你好"]);
  });

  test("ordinary audio is not transcribed", async () => {
    const inbox = join(dir, "inbox");
    let called = false;
    const res = await ingestAttachments(
      [{ name: "song.mp3", mimeType: "audio/mpeg", fetch: async () => Buffer.from("MP3!") }],
      {
        inbox,
        now: () => new Date(2026, 10, 19, 8, 5, 9),
        transcribe: async () => {
          called = true;
          return "should not happen";
        },
      },
    );
    expect(called).toBe(false);
    expect(res.lines).toEqual([`[Attachment saved: ${join(inbox, "20261119-080509-song.mp3")}]`]);
  });

  test("transcription failure keeps the message", async () => {
    const inbox = join(dir, "inbox");
    const res = await ingestAttachments(
      [{ name: "voice.ogg", mimeType: "audio/ogg", voice: true, fetch: async () => Buffer.from("OGG!") }],
      {
        inbox,
        now: () => new Date(2026, 10, 19, 8, 5, 9),
        transcribe: async () => { throw new Error("boom"); },
      },
    );
    expect(res.saved).toBe(1);
    expect(res.lines).toEqual([
      `[Attachment saved: ${join(inbox, "20261119-080509-voice.ogg")}]`,
      "[Voice message could not be transcribed: boom]",
    ]);
  });

  test("skipped voice is not transcribed", async () => {
    const inbox = join(dir, "inbox");
    let called = false;
    const res = await ingestAttachments(
      [{ name: "big.ogg", mimeType: "audio/ogg", voice: true, skipReason: "too big", fetch: async () => Buffer.alloc(0) }],
      {
        inbox,
        transcribe: async () => {
          called = true;
          return "nope";
        },
      },
    );
    expect(called).toBe(false);
    expect(res.lines).toEqual(["[Attachment could not be downloaded: big.ogg (too big)]"]);
  });

  test("no transcriber, no transcript", async () => {
    const inbox = join(dir, "inbox");
    const res = await ingestAttachments(
      [{ name: "voice.ogg", mimeType: "audio/ogg", voice: true, fetch: async () => Buffer.from("OGG!") }],
      { inbox, now: () => new Date(2026, 10, 19, 8, 5, 9) },
    );
    expect(res.lines).toEqual([`[Attachment saved: ${join(inbox, "20261119-080509-voice.ogg")}]`]);
  });
});
