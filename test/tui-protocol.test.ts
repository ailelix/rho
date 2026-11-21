import { describe, expect, test } from "bun:test";
import type { ApprovalView } from "../src/gateway/platform.ts";
import {
  encode, isFrameError, MAX_LINE, parseClientFrame, parseServerFrame, PROTOCOL_VERSION,
  type ClientFrame, type ServerFrame,
} from "../src/tui/protocol.ts";

const view: ApprovalView = {
  id: "id1", tool: "bash", detail: "rm -rf build", reasons: ["recursive deletion"],
  alwaysRules: ["Bash(rm -rf*)"], choices: ["once", "session", "always", "deny"],
};

const clientFrames: ClientFrame[] = [
  { t: "hello", v: PROTOCOL_VERSION },
  { t: "message", text: "hello\nworld" },
  { t: "message", text: "with a picture", images: [{ mime: "image/png", data: "AAAA" }] },
  { t: "approval", id: "id1", choice: "session" },
  { t: "complete", id: "q1", text: "/stop a" },
  { t: "bye" },
];

const serverFrames: ServerFrame[] = [
  { t: "hello", v: PROTOCOL_VERSION, ok: true },
  { t: "refused", why: "another client is connected" },
  { t: "reply", text: "done\n```\ncode\n```" },
  { t: "progress", line: "3/200: bash ls" },
  { t: "finishProgress", ok: false },
  { t: "ack", kind: "steered" },
  { t: "approval", view },
  { t: "settle", id: "id1", outcome: "✅ Allowed once." },
  { t: "completions", id: "q1", items: [{ value: "/stop ab12", label: "ab12  Tidy" }] },
  { t: "approval", view: { ...view, session: { short: "ab12", title: "Tidy" } } },
  { t: "attach", path: "/w/notes.md" },
  { t: "attach", path: "/w/notes.md", caption: "the notes" },
];

describe("round trip", () => {
  test.each(clientFrames.map((f) => [f.t, f] as const))("client %s", (_t, frame) => {
    expect(parseClientFrame(encode(frame))).toEqual(frame);
  });
  test.each(serverFrames.map((f) => [f.t, f] as const))("server %s", (_t, frame) => {
    expect(parseServerFrame(encode(frame))).toEqual(frame);
  });
});

describe("a line is a frame", () => {
  test("encode ends with exactly one newline and embeds none", () => {
    const line = encode({ t: "reply", text: "a\nb\r\nc" });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.slice(0, -1)).not.toContain("\n");
    expect(line.slice(0, -1)).not.toContain("\r");
  });
});

describe("client frames are validated", () => {
  test("unknown type", () => {
    const r = parseClientFrame('{"t":"launch"}');
    expect(isFrameError(r) && r.error).toContain("unknown frame type");
  });
  test("wrong field types", () => {
    expect(isFrameError(parseClientFrame('{"t":"message","text":42}'))).toBe(true);
    expect(isFrameError(parseClientFrame('{"t":"hello","v":"1"}'))).toBe(true);
    expect(isFrameError(parseClientFrame('{"t":"hello","v":1.5}'))).toBe(true);
    expect(isFrameError(parseClientFrame('{"t":"approval","id":"x","choice":"maybe"}'))).toBe(true);
    expect(isFrameError(parseClientFrame('{"t":"message","text":"x","images":[{"mime":"image/png"}]}'))).toBe(true);
  });
  test("not JSON, not an object, and an array", () => {
    expect(isFrameError(parseClientFrame("nope"))).toBe(true);
    expect(isFrameError(parseClientFrame("[]"))).toBe(true);
    expect(isFrameError(parseClientFrame("null"))).toBe(true);
    expect(isFrameError(parseClientFrame('"t"'))).toBe(true);
  });
  test("an oversized line is refused before parsing", () => {
    const r = parseClientFrame(`{"t":"message","text":"${"x".repeat(MAX_LINE)}"}`);
    expect(isFrameError(r) && r.error).toContain("line too long");
  });
  test("unknown extra fields are ignored, for forward compatibility", () => {
    expect(parseClientFrame('{"t":"bye","extra":1}')).toEqual({ t: "bye" });
    expect(parseServerFrame('{"t":"reply","text":"x","seq":9}')).toEqual({ t: "reply", text: "x" });
  });
});

test("v2 frames parse; a v1 hello is refused", () => {
  expect(PROTOCOL_VERSION).toBe(2);
  expect(parseClientFrame('{"t":"complete","id":"q","text":"/s"}')).toEqual({ t: "complete", id: "q", text: "/s" });
  expect(parseServerFrame('{"t":"completions","id":"q","items":[{"value":"v","label":"l"}]}')).toEqual({ t: "completions", id: "q", items: [{ value: "v", label: "l" }] });
  expect(isFrameError(parseServerFrame('{"t":"completions","id":"q","items":[{"value":1}]}'))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: { ...view, session: { short: "a" } } })))).toBe(true);
  // A v1 hello still parses as a frame; the server's version check refuses it (tui-server tests).
  expect(parseClientFrame('{"t":"hello","v":1}')).toEqual({ t: "hello", v: 1 });
});

describe("server frames are validated", () => {
  test("a malformed prompt view is refused", () => {
    expect(isFrameError(parseServerFrame('{"t":"approval","view":{"id":"a"}}'))).toBe(true);
    const badChoice = { ...view, choices: ["once", "maybe"] };
    expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: badChoice })))).toBe(true);
  });
  test("wrong types", () => {
    expect(isFrameError(parseServerFrame('{"t":"finishProgress","ok":"yes"}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"ack","kind":"later"}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"settle","id":"x"}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"attach","path":1}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"hello","v":1}'))).toBe(true);
  });
});
