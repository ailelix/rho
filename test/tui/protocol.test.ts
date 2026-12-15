import { describe, expect, test } from "bun:test";
import type { ApprovalView } from "../../src/approval/view.ts";
import {
  encode, isFrameError, MAX_LINE, parseClientFrame, parseServerFrame, PROTOCOL_VERSION,
  type ClientFrame, type ServerFrame,
} from "../../src/tui/protocol.ts";

const view: ApprovalView = {
  id: "id1", tool: "bash", detail: "rm -rf build", reasons: ["recursive deletion"],
  alwaysRules: ["Bash(rm -rf*)"], choices: ["once", "session", "always", "deny"],
  session: { short: "ab12", title: "Tidy" }, attached: true,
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
  { t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [{ name: "help", description: "List commands", usage: "" }] },
  { t: "refused", why: "another client is connected" },
  { t: "reply", text: "done\n```\ncode\n```" },
  { t: "progress", line: "3/200: bash ls" },
  { t: "detail", line: "✓ read: a.ts" },
  { t: "finishProgress", ok: false },
  { t: "ack", kind: "steered" },
  { t: "approval", view },
  { t: "approval", view: { ...view, fullDetail: "full list line 1\nfull list line 2" } },
  { t: "settle", id: "id1", outcome: "✅ Allowed once." },
  { t: "completions", id: "q1", items: [{ value: "/stop ab12", label: "ab12  Tidy" }] },
  { t: "status", view: { session: { short: "ab12", title: "Tidy" }, model: "p/a", contextTokens: 1200, contextWindow: 200000 } },
  { t: "status", view: { model: "p/a", contextTokens: null, contextWindow: null } },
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

test("a v2 hello is refused", () => {
  expect(PROTOCOL_VERSION).toBe(6);
  expect(parseClientFrame('{"t":"complete","id":"q","text":"/s"}')).toEqual({ t: "complete", id: "q", text: "/s" });
  expect(parseServerFrame('{"t":"completions","id":"q","items":[{"value":"v","label":"l"}]}')).toEqual({ t: "completions", id: "q", items: [{ value: "v", label: "l" }] });
  expect(isFrameError(parseServerFrame('{"t":"completions","id":"q","items":[{"value":1}]}'))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: { ...view, session: { short: "a" } } })))).toBe(true);
  // A v2 hello still parses as a frame; the server's version check refuses it (tui-server tests).
  expect(parseClientFrame('{"t":"hello","v":2}')).toEqual({ t: "hello", v: 2 });
});

test("status frame round-trips; a bad status is refused", () => {
  const ok = { session: { short: "ab12", title: "Tidy" }, model: "p/a", contextTokens: 0, contextWindow: null };
  expect(parseServerFrame(encode({ t: "status", view: ok }).trim())).toEqual({ t: "status", view: ok });
  const bad = (v: unknown) => isFrameError(parseServerFrame(JSON.stringify({ t: "status", view: v })));
  expect(bad({ ...ok, contextTokens: -1 })).toBe(true);
  expect(bad({ ...ok, model: 3 })).toBe(true);
  expect(bad({ ...ok, contextWindow: 1.5 })).toBe(true);
  expect(bad({ ...ok, session: { short: "a" } })).toBe(true);
  expect(bad({ model: "p/a", contextTokens: null })).toBe(true);
  expect(isFrameError(parseServerFrame('{"t":"title","title":"x"}'))).toBe(true);
});

test("a v3 approval view needs its session and attached, and rejects non-string fullDetail", () => {
  const { attached: _a, ...noAttached } = view;
  const { session: _s, ...noSession } = view;
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: noAttached })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: noSession })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: { ...view, fullDetail: 42 } })))).toBe(true);
});

describe("server frames are validated", () => {
  test("a malformed prompt view is refused", () => {
    expect(isFrameError(parseServerFrame('{"t":"approval","view":{"id":"a"}}'))).toBe(true);
    const badChoice = { ...view, choices: ["once", "maybe"] };
    expect(isFrameError(parseServerFrame(JSON.stringify({ t: "approval", view: badChoice })))).toBe(true);
  });
  test("wrong types", () => {
    expect(isFrameError(parseServerFrame('{"t":"finishProgress","ok":"yes"}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"detail","line":42}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"ack","kind":"later"}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"settle","id":"x"}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"attach","path":1}'))).toBe(true);
    expect(isFrameError(parseServerFrame('{"t":"hello","v":1}'))).toBe(true);
  });
});

test("the hello carries the gateway's commands", () => {
  const good = JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [{ name: "new", description: "d", usage: "" }] });
  expect(parseServerFrame(good)).toEqual({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [{ name: "new", description: "d", usage: "" }] });
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, ok: true })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [{ name: "x" }] })))).toBe(true);
  expect(PROTOCOL_VERSION).toBe(6);
});

test("a status view with a plan parses; a bad step is refused", () => {
  const good = JSON.stringify({ t: "status", view: { model: "p/a", contextTokens: null, contextWindow: null, plan: [{ text: "a", status: "pending" }] } });
  expect(parseServerFrame(good)).toEqual({ t: "status", view: { model: "p/a", contextTokens: null, contextWindow: null, plan: [{ text: "a", status: "pending" }] } });
  const bad = JSON.stringify({ t: "status", view: { model: "p/a", contextTokens: null, contextWindow: null, plan: [{ text: "a" }] } });
  expect(isFrameError(parseServerFrame(bad))).toBe(true);
  const notArray = JSON.stringify({ t: "status", view: { model: "p/a", contextTokens: null, contextWindow: null, plan: "nope" } });
  expect(isFrameError(parseServerFrame(notArray))).toBe(true);
});

test("secret frames parse both ways; a bad one is refused", () => {
  expect(parseClientFrame(JSON.stringify({ t: "secret", id: "s1", value: "v" }))).toEqual({ t: "secret", id: "s1", value: "v" });
  expect(parseClientFrame(JSON.stringify({ t: "secret", id: "s1", value: null }))).toEqual({ t: "secret", id: "s1", value: null });
  expect(isFrameError(parseClientFrame(JSON.stringify({ t: "secret", id: "s1" })))).toBe(true);
  expect(parseServerFrame(JSON.stringify({ t: "secret", id: "s1", name: "TOKEN" }))).toEqual({ t: "secret", id: "s1", name: "TOKEN" });
  expect(parseServerFrame(JSON.stringify({ t: "secret", id: "s1", name: "TOKEN", timeoutMs: 5000 }))).toEqual({ t: "secret", id: "s1", name: "TOKEN", timeoutMs: 5000 });
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "secret", id: "s1", name: "TOKEN", timeoutMs: -1 })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "secret", id: "s1", name: "TOKEN", timeoutMs: "5" })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "secret", id: "s1" })))).toBe(true);
});

test("Plan 5: status running/subagents and history frames round-trip and reject invalid payloads", () => {
  const running = { session: { short: "a3f2", title: "Run" }, model: "p/a", contextTokens: 100, contextWindow: 1000, running: true, subagents: 2 };
  expect(parseServerFrame(encode({ t: "status", view: running }).trim())).toEqual({ t: "status", view: running });
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "status", view: { ...running, running: "yes" } })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "status", view: { ...running, subagents: -1 } })))).toBe(true);

  const hist = {
    t: "history" as const,
    entries: [
      { kind: "compacted" as const },
      { kind: "event" as const, event: "resumed" as const },
      { kind: "event" as const, event: "subagent" as const, subagent: "a3f2", ok: true },
      { kind: "you" as const, text: "hi" },
      { kind: "tool" as const, line: "✓ read: a.ts" },
      { kind: "you" as const, text: "steer", steer: true },
      { kind: "rho" as const, text: "done" },
    ],
  };
  expect(parseServerFrame(encode(hist).trim())).toEqual(hist);
  expect(parseServerFrame(encode({ ...hist, append: true }).trim())).toEqual({ ...hist, append: true });
  expect(parseServerFrame(JSON.stringify({ t: "history", entries: [{ kind: "you", text: "hi", extra: 99 }] }))).toEqual({ t: "history", entries: [{ kind: "you", text: "hi" }] });
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "history", entries: [], append: "yes" })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "history", entries: [{ kind: "bad" }] })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "history", entries: [{ kind: "you", text: "x", steer: "yes" }] })))).toBe(true);
});

test("status goal and goal history events round-trip and reject invalid payloads", () => {
  const view = { model: "p/a", contextTokens: 10, contextWindow: 100, goal: { round: 2, maxRounds: 20, status: "active" as const } };
  expect(parseServerFrame(encode({ t: "status", view }).trim())).toEqual({ t: "status", view });
  const withText = { ...view, goal: { ...view.goal, text: "ship it" } };
  expect(parseServerFrame(encode({ t: "status", view: withText }).trim())).toEqual({ t: "status", view: withText });
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "status", view: { ...withText, goal: { ...withText.goal, text: 42 } } })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "status", view: { ...view, goal: { round: -1, maxRounds: 20, status: "active" } } })))).toBe(true);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "status", view: { ...view, goal: { round: 1, maxRounds: 20, status: "weird" } } })))).toBe(true);

  const hist = {
    t: "history" as const,
    entries: [
      { kind: "event" as const, event: "goal_start" as const },
      { kind: "event" as const, event: "goal_continue" as const, round: 2 },
      { kind: "event" as const, event: "learn" as const },
    ],
  };
  expect(parseServerFrame(encode(hist).trim())).toEqual(hist);
  expect(isFrameError(parseServerFrame(JSON.stringify({ t: "history", entries: [{ kind: "event", event: "goal_continue", round: 0 }] })))).toBe(true);
});
