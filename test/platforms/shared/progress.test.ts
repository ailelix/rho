import { expect, test } from "bun:test";
import { DEFAULT_LINE_CHARS, headerFor, ProgressMessage } from "../../../src/platforms/shared/progress.ts";

function setup(o?: { maxChars?: number; lineChars?: number }) {
  const log: string[] = [];
  let t = 0;
  const p = new ProgressMessage(
    async (text) => {
      log.push(`send ${text}`);
      return {
        edit: async (x) => { log.push(`edit ${x}`); },
        delete: async () => { log.push("delete"); },
      };
    },
    { now: () => t, ...o },
  );
  return { log, p, at: (ms: number) => { t = ms; } };
}

test("sends first, then edits at most once per 3 s", async () => {
  const { log, p, at } = setup();
  await p.update("1/200: a"); at(1000);
  await p.update("2/200: b"); at(3000);
  await p.update("3/200: c"); at(5999);
  await p.update("4/200: d"); at(6000);
  await p.update("5/200: e");
  expect(log).toEqual(["send 1/200: a", "edit 3/200: c", "edit 5/200: e"]);
});

test("finish deletes only when ok and cleanup is on, and resets", async () => {
  const { log, p } = setup();
  await p.update("x");
  await p.finish(false, true);
  expect(log).toEqual(["send x"]);
  await p.update("z");
  await p.finish(true, true);
  expect(log).toEqual(["send x", "send z", "delete"]);
  await p.update("y");
  expect(log).toEqual(["send x", "send z", "delete", "send y"]);
});

test("finish keeps the message but forgets it when not deleting", async () => {
  const { log, p } = setup();
  await p.update("x");
  await p.finish(true, false);
  await p.update("y");
  expect(log).toEqual(["send x", "send y"]);
});

test("finish shows the last line an edit was throttled for, unless it deletes", async () => {
  const { log, p, at } = setup();
  await p.update("1/200: a"); at(1000);
  await p.update("↪ Detached (a3f9).");
  await p.finish(true, false);
  expect(log).toEqual(["send 1/200: a", "edit ↪ Detached (a3f9)."]);
  await p.update("x"); at(2000);
  await p.update("y");
  await p.finish(true, true);
  expect(log).toEqual(["send 1/200: a", "edit ↪ Detached (a3f9).", "send x", "delete"]);
});

test("finish does not edit again when the last line was shown", async () => {
  const { log, p, at } = setup();
  await p.update("a"); at(1000);
  await p.update("b"); at(4000);
  await p.update("c");
  await p.finish(false, true);
  expect(log).toEqual(["send a", "edit c"]);
});

test("detailed lines grow one message, keep the last 15 with … N earlier, and honour cleanup", async () => {
  const { log, p, at } = setup();
  await p.detail("✓ read: f1");
  at(3000);
  await p.detail("✓ read: f2");
  expect(log).toEqual(["send ✓ read: f1", "edit ✓ read: f1\n✓ read: f2"]);

  for (let i = 3; i <= 18; i++) {
    at(i * 1000);
    await p.detail(`✓ read: f${i}`);
  }
  await p.finish(true, false);
  const last = log.at(-1)!;
  expect(last.startsWith("edit … 3 earlier\n✓ read: f4\n")).toBe(true);
  expect(last).toContain("✓ read: f18");
  expect(last).not.toContain("✓ read: f3\n");

  await p.detail("✓ bash: ls");
  await p.finish(true, true);
  expect(log.at(-1)).toBe("delete");
});

test("detail + update share one message, shrink below 15 lines at maxChars, and serialize concurrent calls", async () => {
  const { log, p, at } = setup();
  await p.detail("✓ read: a.ts");
  at(3000);
  await p.update("1/200: bash ls");
  expect(log).toEqual(["send ✓ read: a.ts", "edit ✓ read: a.ts\n1/200: bash ls"]);

  at(6000);
  for (let i = 1; i <= 15; i++) await p.detail(`✓ read: ${"x".repeat(180)}-${i}`);
  at(9000);
  await p.update("2/200: done");
  const lastEdit = log.at(-1)!;
  expect(lastEdit.length - "edit ".length).toBeLessThanOrEqual(2000);
  expect(lastEdit).toMatch(/^edit … \d+ earlier\n/);
  expect(lastEdit.endsWith("\n2/200: done")).toBe(true);
  await p.finish(true, true);

  const ops: string[] = [];
  let releaseSend!: () => void;
  const gate = new Promise<void>((r) => { releaseSend = r; });
  const slow = new ProgressMessage(async (text) => {
    ops.push(`send:${text}`);
    await gate;
    return { edit: async (x) => { ops.push(`edit:${x}`); }, delete: async () => { ops.push("delete"); } };
  }, { now: () => 0 });
  const p1 = slow.detail("✓ read: 1");
  const p2 = slow.detail("✓ read: 2");
  const pf = slow.finish(true, false);
  await Promise.resolve();
  releaseSend();
  await Promise.all([p1, p2, pf]);
  expect(ops).toEqual(["send:✓ read: 1\n✓ read: 2"]);
});

test("a header is stored without a handle and sent above the first progress line", async () => {
  const { log, p } = setup();
  await p.header(["TODO · 0/1", "└─ ■ write", "🎯 3/20 · ship it"]);
  expect(log).toEqual([]);
  await p.update("1/200: write");
  expect(log).toEqual(["send TODO · 0/1\n└─ ■ write\n🎯 3/20 · ship it\n1/200: write"]);
});

test("a changed header respects the throttle and an unchanged one does not edit", async () => {
  const { log, p, at } = setup();
  await p.header(["TODO · 0/1"]);
  await p.update("1/200: a");
  at(1000);
  await p.header(["TODO · 1/2"]);
  expect(log).toEqual(["send TODO · 0/1\n1/200: a"]);
  await p.header(["TODO · 1/2"]);
  expect(log).toEqual(["send TODO · 0/1\n1/200: a"]);
  at(3000);
  await p.update("2/200: b");
  expect(log.at(-1)).toBe("edit TODO · 1/2\n2/200: b");
});

test("details give way before the header and the status line at maxChars", async () => {
  const { log, p } = setup({ maxChars: 120 });
  await p.header(["TODO · 0/2", "├─ ■ write", "└─ □ test", "🎯 3/20 · ship it"]);
  for (let i = 0; i < 10; i++) await p.detail(`detail-${i}-${"x".repeat(20)}`);
  await p.update("1/200: write");
  await p.finish(true, false);
  const text = log.at(-1)!.replace(/^edit /, "");
  expect(text.length).toBeLessThanOrEqual(120);
  expect(text.startsWith("TODO · 0/2\n")).toBe(true);
  expect(text.endsWith("\n1/200: write")).toBe(true);
  expect(text).not.toContain("detail-0-");
  expect(text).not.toContain("detail-8-");
});

test("finish keeps a throttled header in the final edit and then clears it", async () => {
  const { log, p, at } = setup();
  await p.update("1/200: a");
  at(1000);
  await p.header(["TODO · 0/1", "└─ ■ write"]);
  await p.finish(true, false);
  expect(log).toEqual(["send 1/200: a", "edit TODO · 0/1\n└─ ■ write\n1/200: a"]);
  await p.update("next run");
  expect(log.at(-1)).toBe("send next run");
});

test("a header arriving while the first send is in flight reaches the final edit", async () => {
  const log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let markSending!: () => void;
  const sending = new Promise<void>((resolve) => { markSending = resolve; });
  const p = new ProgressMessage(async (text) => {
    markSending();
    await gate;
    log.push(`send ${text}`);
    return { edit: async (next) => { log.push(`edit ${next}`); }, delete: async () => {} };
  });
  const first = p.update("turn");
  await sending;
  const changed = p.header(["TODO · 0/1", "└─ ■ write"]);
  release();
  await Promise.all([first, changed]);
  await p.finish(true, false);
  expect(log).toEqual(["send turn", "edit TODO · 0/1\n└─ ■ write\nturn"]);
});

test("headerFor uses the shared todo and goal format", () => {
  expect(headerFor({
    model: "p/a",
    contextTokens: null,
    contextWindow: null,
    plan: [{ text: "write", status: "in_progress" }],
    goal: { round: 3, maxRounds: 0, status: "active", text: "ship it" },
  })).toEqual(["TODO · 0/1", "└─ ■ write", "🎯 3/∞ · ship it"]);
  expect(headerFor({
    model: "p/a",
    contextTokens: null,
    contextWindow: null,
    plan: [{ text: "write", status: "done" }],
  })).toEqual(["✓ TODO 1/1"]);
});

test("each progress and detail line is cut to lineChars with an ellipsis", async () => {
  const { log, p } = setup();
  const long = "💻 bash: " + "x".repeat(300);
  await p.detail(long);
  await p.finish(false, false);
  const sent = log[0]!.slice("send ".length);
  expect([...sent].length).toBe(DEFAULT_LINE_CHARS);
  expect(sent.endsWith("…")).toBe(true);
  expect(sent.startsWith("💻 bash: xxx")).toBe(true);

  const custom = setup({ lineChars: 20, maxChars: 50 });
  await custom.p.update("a".repeat(40));
  expect([...custom.log[0]!.slice("send ".length)].length).toBe(20);
});
