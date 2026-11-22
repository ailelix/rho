import { afterEach, expect, test } from "bun:test";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import type { ApprovalView, StatusView } from "../src/gateway/platform.ts";
import type { ServerFrame } from "../src/tui/protocol.ts";
import type { TuiView } from "../src/tui/run.ts";
import { type Screen, startScreen } from "../src/tui/screen/app.ts";

/** pi-tui's Terminal with nothing behind it: input is fed by the test and writes are kept. */
class FakeTerminal implements Terminal {
  columns = 80;
  rows = 24;
  readonly kittyProtocolActive = false;
  readonly writes: string[] = [];
  private onInput: (data: string) => void = () => {};
  start(onInput: (data: string) => void, _onResize: () => void): void { this.onInput = onInput; }
  stop(): void {}
  async drainInput(): Promise<void> {}
  write(data: string): void { this.writes.push(data); }
  moveBy(): void {}
  hideCursor(): void {}
  showCursor(): void {}
  clearLine(): void {}
  clearFromCursor(): void {}
  clearScreen(): void {}
  setTitle(): void {}
  setProgress(): void {}
  setProgramStatus(): void {}
  /** One chunk of input, as the terminal would deliver it. */
  input(data: string): void { this.onInput(data); }
}

const status: StatusView = {
  session: { short: "a3f2", title: "Fix TUI" },
  model: "openai/gpt-5.5",
  contextTokens: 12_300,
  contextWindow: 200_000,
};
const prompt: ApprovalView = {
  id: "p1",
  tool: "bash",
  detail: "bun test src/tui",
  reasons: ["not on the allow list"],
  alwaysRules: ["bash:bun test *"],
  choices: ["once", "session", "always", "deny"],
  session: { short: "a3f2", title: "Fix TUI" },
  attached: true,
};

let screens: Screen[] = [];
afterEach(() => {
  for (const s of screens) s.stop();
  screens = [];
});

function setup(frames: ServerFrame[] = []) {
  const term = new FakeTerminal();
  const clock = { t: 0 };
  const sent: string[] = [];
  const answers: [string, string][] = [];
  let quits = 0;
  let listener: ((f: ServerFrame) => void) | undefined;
  const view: TuiView = {
    send: (text) => { sent.push(text); },
    answer: (id, choice) => { answers.push([id, choice]); },
    quit: () => { quits++; },
    commands: [],
    subscribe: (fn) => { listener = fn; },
    complete: async () => [],
  };
  const screen = startScreen({ view, frames, terminal: term, now: () => new Date(clock.t) });
  screens.push(screen);
  const feed = (f: ServerFrame) => {
    if (!listener) throw new Error("the screen did not subscribe");
    listener(f);
  };
  // What the owner reads: colours, the cursor marker and the fake cursor are left out.
  const lines = (width = 80) => screen.render(width).map(stripTerminalSequences);
  const index = (text: string, width = 80) => lines(width).findIndex((l) => l.includes(text));
  return { term, clock, sent, answers, quits: () => quits, feed, screen, lines, index };
}

test("the status line sits between the messages and the editor", () => {
  // The status arrives with the frames already received; the reply arrives through the subscription.
  const s = setup([{ t: "status", view: status }]);
  s.feed({ t: "reply", text: "Hello from rho" });
  s.term.input("draft");
  const reply = s.index("Hello from rho");
  const line = s.index("a3f2:Fix TUI");
  const editor = s.index("draft");
  expect(reply).toBeGreaterThanOrEqual(0);
  expect(reply).toBeLessThan(line);
  // The status line is the editor's top edge, and nothing is drawn below the editor's text.
  expect(editor).toBe(line + 1);
  expect(s.lines().length).toBe(editor + 1);
  expect(s.lines()[line]).toContain("gpt-5.5 · 12.3k/200k");
});

test("a prompt shows above the status line, and Enter after the arm delay answers it", () => {
  const s = setup([{ t: "status", view: status }]);
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 100;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
  expect(s.sent).toEqual([]);
  const popup = s.index("🔐 bash · a3f2:Fix TUI");
  expect(popup).toBeGreaterThanOrEqual(0);
  expect(popup).toBeLessThan(s.index("── a3f2:Fix TUI"));
});

test("a draft keeps Enter for the editor while a prompt waits", () => {
  const s = setup();
  s.term.input("hi");
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  s.term.input("\r");
  expect(s.sent).toEqual(["hi"]);
  expect(s.answers).toEqual([]);
  // The sent text is a `you` line, and the popup is still waiting.
  expect(s.index("you")).toBeGreaterThanOrEqual(0);
  expect(s.index("🔐 bash")).toBeGreaterThanOrEqual(0);
});

test("Tab moves into the popup when there is a draft", () => {
  const s = setup();
  s.term.input("hi");
  s.feed({ t: "approval", view: prompt });
  expect(s.index("Tab to answer")).toBeGreaterThanOrEqual(0);
  s.term.input("\t");
  s.term.input("\x1b[C");
  s.clock.t = 600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "session"]]);
  expect(s.sent).toEqual([]);
  expect(s.lines().at(-1)).toContain("hi");
});

test("Ctrl+C quits", async () => {
  const s = setup();
  s.term.input("\x03");
  await s.screen.done;
  expect(s.quits()).toBe(1);
});

test("quitting leaves what was drawn in place and the cursor below it", async () => {
  const s = setup([{ t: "reply", text: "Hello from rho" }]);
  // Wait for the first frame to reach the terminal.
  while (!s.term.writes.join("").includes("Hello from rho")) await Bun.sleep(5);
  const before = s.term.writes.length;
  s.term.input("\x03");
  await s.screen.done;
  const after = s.term.writes.slice(before).join("");
  expect(after).not.toMatch(/\x1b\[[23]?J/);
  expect(after.endsWith("\r\n")).toBe(true);
});

test("a prompt too narrow to draw never takes a key", () => {
  const s = setup();
  s.term.columns = 10;
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  // Wide enough again, the popup is drawn and takes the keys.
  s.term.columns = 80;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
});

test("a settled prompt leaves the popup, and its outcome is a message", () => {
  const s = setup();
  s.feed({ t: "approval", view: prompt });
  s.feed({ t: "settle", id: "p1", outcome: "Approved for this session." });
  expect(s.index("🔐 bash")).toBe(-1);
  expect(s.index("Approved for this session.")).toBeGreaterThanOrEqual(0);
});

test("progress shows its line until finishProgress; an ack shows its copy until the next progress", () => {
  const s = setup([{ t: "status", view: status }]);
  s.feed({ t: "progress", line: "1/50: bash bun test" });
  const at = s.index("1/50: bash bun test");
  expect(at).toBeGreaterThanOrEqual(0);
  expect(at).toBeLessThan(s.index("── a3f2:Fix TUI"));
  s.feed({ t: "ack", kind: "steered" });
  expect(s.index("↪️ Steered.")).toBeGreaterThanOrEqual(0);
  expect(s.index("1/50: bash bun test")).toBe(-1);
  s.feed({ t: "progress", line: "2/50: read README.md" });
  expect(s.index("↪️ Steered.")).toBe(-1);
  expect(s.index("2/50: read README.md")).toBeGreaterThanOrEqual(0);
  s.feed({ t: "ack", kind: "queued" });
  expect(s.index("⏳ Queued.")).toBeGreaterThanOrEqual(0);
  s.feed({ t: "finishProgress", ok: true });
  expect(s.index("⏳ Queued.")).toBe(-1);
  expect(s.index("2/50: read README.md")).toBe(-1);
});

test("attachments and refusals are system lines", () => {
  const s = setup();
  s.feed({ t: "attach", path: "/work/out.png", caption: "the chart" });
  s.feed({ t: "refused", why: "another client is connected" });
  expect(s.index("[file] /work/out.png — the chart")).toBeGreaterThanOrEqual(0);
  expect(s.index("another client is connected")).toBeGreaterThanOrEqual(0);
  expect(s.lines().filter((l) => l.includes("system")).length).toBe(2);
});
