import { describe, expect, test } from "bun:test";
import { parseWebClientFrame, stringifyWebFrame, type WebServerFrame } from "../../src/web/protocol.ts";

describe("web protocol", () => {
  test("parses valid text message and slash commands", () => {
    expect(parseWebClientFrame(JSON.stringify({ type: "message", text: "hello" }))).toEqual({
      ok: true,
      frame: { type: "message", text: "hello" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "message", text: "/new" }))).toEqual({
      ok: true,
      frame: { type: "message", text: "/new" },
    });
  });

  test("parses message with valid images", () => {
    const frame = {
      type: "message",
      text: "",
      images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
    };
    const parsed = parseWebClientFrame(JSON.stringify(frame));
    expect(parsed).toEqual({
      ok: true,
      frame: { type: "message", text: "", images: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }] },
    });
  });

  test("rejects empty message with no text and no images", () => {
    const parsed = parseWebClientFrame(JSON.stringify({ type: "message", text: "   " }));
    expect(parsed.ok).toBe(false);
  });

  test("rejects malformed or non-image attachments", () => {
    const nonImg = parseWebClientFrame(
      JSON.stringify({ type: "message", text: "hi", images: [{ data: "abc", mimeType: "application/pdf" }] }),
    );
    expect(nonImg.ok).toBe(false);

    const badShape = parseWebClientFrame(
      JSON.stringify({ type: "message", text: "hi", images: [{ data: 123, mimeType: "image/png" }] }),
    );
    expect(badShape.ok).toBe(false);
  });

  test("parses approve, secret, complete, session controls, and hello", () => {
    expect(parseWebClientFrame(JSON.stringify({ type: "hello" }))).toEqual({
      ok: true,
      frame: { type: "hello" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "approve", id: "ap-1", choice: "once" }))).toEqual({
      ok: true,
      frame: { type: "approve", id: "ap-1", choice: "once" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "secret", id: "sec-1", value: "tok" }))).toEqual({
      ok: true,
      frame: { type: "secret", id: "sec-1", value: "tok" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "secret", id: "sec-2" }))).toEqual({
      ok: true,
      frame: { type: "secret", id: "sec-2" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "complete", text: "/mod", seq: 7 }))).toEqual({
      ok: true,
      frame: { type: "complete", text: "/mod", seq: 7 },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "session_load", target: "abc1" }))).toEqual({
      ok: true,
      frame: { type: "session_load", target: "abc1" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "session_new" }))).toEqual({
      ok: true,
      frame: { type: "session_new" },
    });
    expect(parseWebClientFrame(JSON.stringify({ type: "sessions" }))).toEqual({
      ok: true,
      frame: { type: "sessions" },
    });
  });

  test("rejects invalid approval choices, empty ids, and unknown frame types", () => {
    expect(parseWebClientFrame("not-json").ok).toBe(false);
    expect(parseWebClientFrame(JSON.stringify({ type: "approve", id: "ap-1", choice: "forever" })).ok).toBe(false);
    expect(parseWebClientFrame(JSON.stringify({ type: "approve", id: "", choice: "once" })).ok).toBe(false);
    expect(parseWebClientFrame(JSON.stringify({ type: "secret", id: "" })).ok).toBe(false);
    expect(parseWebClientFrame(JSON.stringify({ type: "session_load", target: "   " })).ok).toBe(false);
    expect(parseWebClientFrame(JSON.stringify({ type: "bogus" })).ok).toBe(false);
  });

  test("serializes server frames cleanly", () => {
    const frame: WebServerFrame = {
      type: "reply",
      text: "Hello world",
    };
    expect(JSON.parse(stringifyWebFrame(frame))).toEqual(frame);
  });
});
