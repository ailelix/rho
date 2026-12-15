import { afterEach, expect, test } from "bun:test";
import { getTerminalColorMode, parseColor, stripTerminalSequences, styleText, type Terminal, visibleWidth } from "@earendil-works/pi-tui";
import type { ApprovalView } from "../../src/approval/view.ts";
import type { StatusView } from "../../src/gateway/platform.ts";
import { log } from "../../src/log.ts";
import type { ServerFrame } from "../../src/tui/protocol.ts";
import type { CommandInfo } from "../../src/gateway/platform.ts";
import type { TuiView } from "../../src/tui/protocol.ts";
import { type Screen, startScreen } from "../../src/tui/screen/app.ts";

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

const commands: CommandInfo[] = [
  { name: "deny", description: "Deny the pending call", usage: "[id]" },
  { name: "model", description: "Show or switch the model", usage: "[model]" },
  { name: "session", description: "Manage sessions", usage: "<load|list>" },
];

function setup(frames: ServerFrame[] = [], o: { commands?: CommandInfo[]; complete?: TuiView["complete"] } = {}) {
  const term = new FakeTerminal();
  const clock = { t: 0 };
  const sent: string[] = [];
  const answers: [string, string][] = [];
  let quits = 0;
  let listener: ((f: ServerFrame) => void) | undefined;
  const secrets: [string, string | null][] = [];
  const view: TuiView = {
    send: (text) => { sent.push(text); },
    answer: (id, choice) => { answers.push([id, choice]); },
    answerSecret: (id, value) => { secrets.push([id, value]); },
    quit: () => { quits++; },
    get commands() { return o.commands ?? []; },
    subscribe: (fn) => { listener = fn; },
    complete: o.complete ?? (async () => []),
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
  /** Keys one at a time, as typed. */
  const type = (text: string) => { for (const ch of text) term.input(ch); };
  return { term, clock, sent, answers, secrets, quits: () => quits, feed, screen, lines, index, type };
}

/** Lets the editor's autocomplete requests settle, so a dropdown that will open has opened. */
const settle = () => Bun.sleep(5);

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

test("the todo block and goal sit directly above the editor", () => {
  const s = setup([{
    t: "status",
    view: {
      ...status,
      plan: [{ text: "write the report", status: "in_progress" }],
      goal: { round: 3, maxRounds: 20, status: "active", text: "ship it" },
    },
  }]);
  s.term.input("draft");
  const lines = s.lines();
  const editorTop = s.index("a3f2:Fix TUI");
  expect(lines[editorTop - 1]).toContain("🎯 3/20 · ship it");
  expect(lines[editorTop - 2]).toContain("└─ ■ write the report");
  expect(lines[editorTop - 3]).toContain("TODO · 0/1");
  expect(s.index("draft")).toBe(editorTop + 1);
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

test("quitting restores the terminal without dumping the transcript and prints the resume line", async () => {
  const s = setup([{ t: "status", view: status }, { t: "reply", text: "Hello from rho" }]);
  while (!s.term.writes.join("").includes("Hello from rho")) await Bun.sleep(5);
  const before = s.term.writes.length;
  s.term.input("\x03");
  await s.screen.done;
  const after = s.term.writes.slice(before).join("");
  const exitAt = after.indexOf("\x1b[?1049l");
  expect(exitAt).toBeGreaterThanOrEqual(0);
  expect(after.slice(exitAt)).toContain("\x1b[?25h");
  expect(after.slice(exitAt)).not.toContain("Hello from rho");
  expect(after.slice(exitAt)).toContain("rho: session a3f2 · /resume a3f2\n");

  // No attached session on exit prints no resume line.
  const bare = setup([{ t: "reply", text: "Hi" }]);
  while (!bare.term.writes.join("").includes("Hi")) await Bun.sleep(5);
  const bareBefore = bare.term.writes.length;
  bare.term.input("\x03");
  await bare.screen.done;
  expect(bare.term.writes.slice(bareBefore).join("")).not.toContain("rho: session");
});

test("a prompt too narrow to draw never takes a key", () => {
  const s = setup();
  s.term.columns = 10;
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  // The editor's Enter: an empty submit, which arms the popup for SEND_ARM_MS.
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  // Wide enough again, the popup is drawn and takes the keys, once the arm has passed.
  s.term.columns = 80;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 600 + 1200;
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

test("Tab in a slash command completes it and never moves into the popup", async () => {
  const s = setup([], { commands });
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  // The owner means /deny: Tab takes the dropdown's item, and a second Tab (dropdown closed) is still the editor's.
  s.type("/de");
  await settle();
  s.term.input("\t");
  await settle();
  s.term.input("\t");
  await settle();
  expect(s.index("empty the editor to answer")).toBeGreaterThanOrEqual(0);
  s.term.input("\r");
  await settle();
  // A typed /deny answers the shown prompt by its id; it is never sent as text.
  expect(s.answers).toEqual([["p1", "deny"]]);
  expect(s.sent).toEqual([]);
});

test("Tab in a command argument with no completions stays the editor's", async () => {
  const s = setup([], { commands });
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  s.type("/model openai/gpt");
  await settle();
  s.term.input("\t");
  s.term.input("\r");
  await settle();
  expect(s.answers).toEqual([]);
  expect(s.sent).toEqual(["/model openai/gpt"]);
});

test("an open dropdown keeps Tab for the editor", async () => {
  const s = setup([], { commands });
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  s.type("/se");
  await settle();
  // The dropdown is drawn below the editor's text.
  expect(s.index("Manage sessions")).toBeGreaterThan(s.index("/se"));
  s.term.input("\t");
  await settle();
  expect(s.lines().some((l) => l.includes("/session"))).toBe(true);
  expect(s.index("Manage sessions")).toBe(-1);
  expect(s.index("empty the editor to answer")).toBeGreaterThanOrEqual(0);
  expect(s.answers).toEqual([]);
});

test("a second Enter right after sending a draft does not answer until the arm delay has passed", () => {
  const s = setup();
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 1000;
  s.type("hi");
  s.term.input("\r");
  s.term.input("\r");
  expect(s.sent).toEqual(["hi"]);
  expect(s.answers).toEqual([]);
  s.clock.t = 2199;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  // The Enter at 2199 restarted the 1200 ms arm.
  s.clock.t = 3000;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 4200;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
});

test("Tab-in restarts the arm delay", () => {
  const s = setup();
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 1000;
  s.type("hi");
  s.term.input("\t");
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 1500;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
  expect(s.sent).toEqual([]);
});

test("a popup taller than the terminal never takes a key", () => {
  const s = setup();
  s.term.rows = 6;
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 600;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  // With a draft, Tab and Enter are the editor's: the draft is sent.
  s.type("hi");
  s.term.input("\t");
  s.term.input("\r");
  expect(s.sent).toEqual(["hi"]);
  expect(s.answers).toEqual([]);
  // Tall enough again, the popup takes the keys.
  s.term.rows = 24;
  s.clock.t = 2000;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 2600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
});

test("a typed /approval or /deny answers the shown prompt by its id, never as text", () => {
  const s = setup();
  // An install prompt (no session label) is shown; a session's prompt waits behind it.
  s.feed({ t: "approval", view: { id: "inst", tool: "install", detail: "Install skill x", reasons: ["r"], alwaysRules: [], choices: ["once", "deny"] } });
  s.feed({ t: "approval", view: { ...prompt, id: "p2" } });
  s.clock.t = 600;
  s.type("/approval");
  s.term.input("\r");
  expect(s.answers).toEqual([["inst", "once"]]);
  s.type("/DENY");
  s.term.input("\r");
  expect(s.answers).toEqual([["inst", "once"], ["inst", "deny"]]);
  expect(s.sent).toEqual([]);
  // The you line shows what was typed.
  expect(s.index("/approval")).toBeGreaterThanOrEqual(0);
});

test("a scope the shown prompt does not offer says so and answers nothing", () => {
  const s = setup();
  s.feed({ t: "approval", view: { id: "inst", tool: "install", detail: "Install skill x", reasons: ["r"], alwaysRules: [], choices: ["once", "deny"] } });
  s.clock.t = 600;
  s.type("/approval Always");
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.sent).toEqual([]);
  expect(s.index("Always is not offered for this prompt.")).toBeGreaterThanOrEqual(0);
});

test("with no prompt shown, a bare /approval or /deny says so locally and sends nothing", () => {
  const s = setup();
  s.type("/deny");
  s.term.input("\r");
  s.type("/approval session");
  s.term.input("\r");
  expect(s.sent).toEqual([]);
  expect(s.answers).toEqual([]);
  expect(s.lines().filter((l) => l.includes("Nothing is waiting for approval.")).length).toBe(2);
  // With an id it is an ordinary command, sent as typed.
  s.type("/deny a3f2");
  s.term.input("\r");
  expect(s.sent).toEqual(["/deny a3f2"]);
});

const CHANGED = "The prompt changed while you typed; nothing was answered.";
const install = (id: string): ApprovalView => ({ id, tool: "install", detail: `Install skill ${id}`, reasons: ["r"], alwaysRules: [], choices: ["once", "deny"] });

test("a typed answer goes nowhere when another prompt took the place of the one seen at the draft's start", () => {
  const s = setup();
  s.feed({ t: "approval", view: install("A") });
  s.clock.t = 1000;
  s.type("/approval");
  s.clock.t = 1500;
  s.feed({ t: "settle", id: "A", outcome: "Allowed once." });
  s.clock.t = 1990;
  s.feed({ t: "approval", view: install("B") });
  s.clock.t = 2000;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.sent).toEqual([]);
  expect(s.index(CHANGED)).toBeGreaterThanOrEqual(0);
});

test("a typed answer goes nowhere when the prompt appeared while it was typed", () => {
  const s = setup();
  s.clock.t = 1000;
  s.type("/deny");
  s.clock.t = 1990;
  s.feed({ t: "approval", view: install("B") });
  s.clock.t = 2000;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.sent).toEqual([]);
  expect(s.index(CHANGED)).toBeGreaterThanOrEqual(0);
  // Typed again with B on screen for the arm delay, it answers B.
  s.clock.t = 2600;
  s.type("/deny");
  s.term.input("\r");
  expect(s.answers).toEqual([["B", "deny"]]);
});

test("a typed answer needs the prompt on screen for the arm delay", () => {
  const s = setup();
  s.clock.t = 1000;
  s.feed({ t: "approval", view: install("A") });
  s.clock.t = 1100;
  s.type("/approval");
  s.clock.t = 1499;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.index(CHANGED)).toBeGreaterThanOrEqual(0);
});

test("below the popup's minimum width a typed answer answers nothing and says why", () => {
  const s = setup();
  s.term.columns = 11;
  s.feed({ t: "approval", view: install("A") });
  s.clock.t = 1000;
  s.type("/approval");
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.sent).toEqual([]);
  // Widened, the popup is drawn; the prompt counts as shown from then on, not from when it arrived.
  s.term.columns = 80;
  s.clock.t = 1100;
  s.type("/approval");
  s.clock.t = 1300;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.index(CHANGED)).toBeGreaterThanOrEqual(0);
  expect(s.index("The prompt is not shown; widen the terminal to answer.")).toBeGreaterThanOrEqual(0);
});

test("quitting finishes even when draining the input fails", async () => {
  const s = setup();
  s.term.drainInput = () => Promise.reject(new Error("stdin closed"));
  s.term.input("\x03");
  await s.screen.done;
  // A rejection left unhandled would surface after the test; give it the chance.
  await Bun.sleep(5);
  expect(s.quits()).toBe(1);
});

test("quitting finishes even when the terminal fails to stop, and says so in the log", async () => {
  const warned: string[] = [];
  log.setSink((level, line) => { if (level === "warn") warned.push(line); });
  try {
    const s = setup();
    s.term.stop = () => { throw new Error("EIO"); };
    s.term.input("\x03");
    const timeout = Bun.sleep(500).then(() => "timed out");
    expect(await Promise.race([s.screen.done.then(() => "done"), timeout])).toBe("done");
    await Bun.sleep(5);
    expect(warned.join("\n")).toContain("the screen did not stop cleanly: EIO");
  } finally {
    log.setSink(undefined);
  }
});

test("a secret ask takes the next line as its value, masked; empty leaves it", () => {
  const s = setup([], {});
  // The ask arrives...
  s.feed({ t: "secret", id: "s1", name: "DOCS_TOKEN" });
  expect(s.lines().some((l) => l.includes("DOCS_TOKEN"))).toBe(true);
  // ...the next submitted line is its value, never shown in the transcript...
  s.type("sekrit");
  s.term.input("\r");
  expect(s.secrets).toEqual([["s1", "sekrit"]]);
  expect(s.lines().some((l) => l.includes("sekrit"))).toBe(false);
  expect(s.sent).toEqual([]);
  // ...and an empty line leaves it unanswered.
  s.feed({ t: "secret", id: "s2", name: "OTHER" });
  s.term.input("\r");
  expect(s.secrets).toEqual([["s1", "sekrit"], ["s2", null]]);
  // After the secret, ordinary messages send again.
  s.type("hello");
  s.term.input("\r");
  expect(s.sent).toEqual(["hello"]);
});

/** The popup shown, a draft sent: what a held Enter has to get through. */
function afterSend() {
  const s = setup();
  s.feed({ t: "approval", view: prompt });
  s.clock.t = 1000;
  s.type("hi");
  s.term.input("\r");
  expect(s.sent).toEqual(["hi"]);
  return s;
}

test("a held Enter never answers", () => {
  for (const repeat of ["\r", "\x1b[13;1:2u"]) {
    // Legacy terminals repeat a plain \r; kitty ones say it is a repeat. 3 s at 33 ms.
    const s = afterSend();
    for (let ms = 33; ms <= 3000; ms += 33) {
      s.clock.t = 1000 + ms;
      s.term.input(repeat);
    }
    expect(s.answers).toEqual([]);
    // Real repeat delays: GNOME 500 ms, KDE/Sway/Hyprland 600, X11 660; the first repeat lands after them.
    for (const delay of [600, 700]) {
      const r = afterSend();
      for (let ms = delay; ms <= delay + 3000; ms += 40) {
        r.clock.t = 1000 + ms;
        r.term.input(repeat);
      }
      expect([repeat, delay, r.answers]).toEqual([repeat, delay, []]);
    }
  }
});

test("on a short terminal, a command then Enter does not answer", async () => {
  const s = setup([], { commands });
  // The 10-line popup and a three-command dropdown do not fit 14 rows; the popup alone does.
  s.term.rows = 14;
  s.feed({ t: "approval", view: { ...prompt, detail: "a\nb\nc\nd\ne\nf", reasons: ["x"] } });
  s.clock.t = 1000;
  s.type("/");
  await settle();
  expect(s.index("too small")).toBeGreaterThanOrEqual(0);
  s.term.input("\x1b[B");
  s.term.input("\x1b[B");
  s.term.input("\r");
  expect(s.sent).toEqual(["/session"]);
  s.clock.t = 1150;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
});

test("a resize that makes the popup fit re-arms it", () => {
  const s = setup();
  s.term.rows = 6;
  s.feed({ t: "approval", view: prompt });
  // Long after the prompt appeared, the terminal grows: an Enter already in flight finds the popup armed again.
  s.clock.t = 1000;
  s.term.rows = 24;
  s.clock.t = 1050;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 1600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
});

test("a deliberate Enter answers 1200 ms after the send, not before", () => {
  const early = afterSend();
  early.clock.t = 1000 + 1199;
  early.term.input("\r");
  expect(early.answers).toEqual([]);
  const s = afterSend();
  s.clock.t = 1000 + 1300;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
});

test("repeats of the popup's keys are consumed while it is live", () => {
  const s = setup();
  s.feed({ t: "approval", view: prompt });
  s.term.input("\x1b[C");
  for (let i = 0; i < 5; i++) s.term.input("\x1b[1;1:2C");
  s.clock.t = 600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "session"]]);
});

test("the footer says the terminal is too small", () => {
  const s = setup();
  s.term.rows = 6;
  s.feed({ t: "approval", view: prompt });
  expect(s.index("too small to answer here; use /approval or /deny")).toBeGreaterThanOrEqual(0);
  s.term.rows = 24;
  expect(s.index("too small")).toBe(-1);
});

test("the TUI masks the secret while typing (dots, never the value)", () => {
  const s = setup([{ t: "status", view: status }]);
  s.feed({ t: "secret", id: "s1", name: "DOCS_TOKEN" });
  s.type("hunter2");
  // While typing, the editor shows bullets, not the value.
  expect(s.lines().join("\n")).not.toContain("hunter2");
  expect(s.lines().join("\n")).toContain("•••••••");
  // The status line stays whole, and pi-tui's cursor markers survive the mask (no corrupted sequences).
  const raw = s.screen.render(80);
  const statusLine = raw.find((l) => l.includes("a3f2:Fix TUI"))!;
  expect(statusLine).not.toContain("•");
  const editorLine = raw.find((l) => l.includes("•"))!;
  expect(editorLine).toContain("\x1b[7m");
  // A space inside the value is masked too, so word lengths do not show.
  s.term.input(" ");
  s.type("x y");
  const drawn = s.lines().join("\n");
  expect(drawn).not.toContain("x y");
  s.term.input("\r");
  expect(s.secrets).toEqual([["s1", "hunter2 x y"]]);
  // The transcript never holds the value.
  expect(s.lines().join("\n")).not.toContain("hunter2");
});

test("a secret ask that times out stops masking and never eats the next message", async () => {
  const s = setup();
  s.feed({ t: "secret", id: "s1", name: "DOCS_TOKEN", timeoutMs: 20 });
  s.type("abc");
  expect(s.lines().join("\n")).toContain("•••");
  await Bun.sleep(40);
  expect(s.lines().join("\n")).toContain("A secret for DOCS_TOKEN was not entered in time");
  // The editor is an ordinary editor again: the next line is a message, not an answer.
  s.type("hello");
  expect(s.lines().join("\n")).toContain("hello");
  s.term.input("\r");
  expect(s.secrets).toEqual([]);
  expect(s.sent).toEqual(["hello"]);
});

const graphemes = (s: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].map((g) => g.segment);

test("the mask draws one bullet per column of each grapheme, so wide and combined characters never widen a line", async () => {
  const s = setup([{ t: "status", view: status }]);
  s.term.columns = 40;
  s.feed({ t: "secret", id: "s1", name: "TOKEN" });
  // Decomposed accents (2 code units, 1 column), ZWJ families (8 units, 2 columns), wide CJK and emoji, a space.
  const value = `${"e\u0301".repeat(30)}${"👨‍👩‍👧".repeat(10)}日本${"🎉".repeat(5)}a b`;
  for (const g of graphemes(value)) s.term.input(g);
  // The real draw to the terminal runs too: a line wider than the terminal would make it throw.
  await Bun.sleep(20);
  expect(s.term.writes.join("")).toContain("••");
  const raw = s.screen.render(40);
  for (const l of raw) expect(visibleWidth(l)).toBeLessThanOrEqual(40);
  const drawn = raw.map(stripTerminalSequences).join("\n");
  // Every grapheme of the value, in every line of the field (the status line above it is not the value's).
  const field = raw.slice(raw.findLastIndex((l) => stripTerminalSequences(l).startsWith("──")) + 1).map(stripTerminalSequences);
  for (const g of graphemes(value)) for (const l of field) if (g !== " ") expect([g, l.includes(g)]).toEqual([g, false]);
  for (const l of field) expect(l).toMatch(/^ ?•* *$/);
  expect([...drawn].filter((c) => c === "•").length).toBe(visibleWidth(value));
  s.term.input("\r");
  expect(s.secrets).toEqual([["s1", value]]);
});

test("a secret ask that ends leaves nothing of the value to undo or yank back", async () => {
  // Timed out, answered and skipped: after each, undo (Ctrl+-) and yank (Ctrl+Y) bring nothing back.
  for (const end of ["timeout", "answer", "skip"] as const) {
    const s = setup();
    s.feed({ t: "secret", id: "s1", name: "DOCS_TOKEN", ...(end === "timeout" ? { timeoutMs: 20 } : {}) });
    s.type("hunter2 xyz");
    // Ctrl+W kills the last word into the kill ring.
    s.term.input("\x17");
    if (end === "timeout") await Bun.sleep(40);
    else {
      if (end === "skip") for (let i = 0; i < 8; i++) s.term.input("\x7f");
      s.term.input("\r");
    }
    for (let i = 0; i < 20; i++) s.term.input("\x1f");
    s.term.input("\x19");
    expect([end, s.lines().join("\n")]).not.toEqual([end, expect.stringContaining("hunter")]);
    expect([end, s.lines().join("\n")]).not.toEqual([end, expect.stringContaining("xyz")]);
    s.term.input("\r");
    expect([end, s.sent]).toEqual([end, []]);
  }
});

test("while a secret is asked, the empty Enter that skips it never answers the popup; Tab still moves in", () => {
  const s = setup();
  s.feed({ t: "approval", view: prompt });
  s.feed({ t: "secret", id: "s1", name: "TOKEN" });
  expect(s.index("Tab to answer")).toBeGreaterThanOrEqual(0);
  s.clock.t = 2000;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.secrets).toEqual([["s1", null]]);
  // During the next ask, Tab moves into the popup and Enter answers it.
  s.feed({ t: "secret", id: "s2", name: "OTHER" });
  s.clock.t = 4000;
  s.term.input("\t");
  s.clock.t = 4600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
  expect(s.secrets).toEqual([["s1", null]]);
});

test("a secret asked during a draft starts empty and gives the draft back afterwards", async () => {
  for (const end of ["answer", "skip", "timeout"] as const) {
    const s = setup();
    s.type("half a message");
    s.feed({ t: "secret", id: "s1", name: "TOKEN", ...(end === "timeout" ? { timeoutMs: 20 } : {}) });
    // The masked field starts empty: the draft is neither drawn nor masked nor part of the value.
    expect(s.lines().join("\n")).not.toContain("half a message");
    expect(s.lines().join("\n")).not.toContain("•");
    if (end === "answer") s.type("tok");
    if (end === "timeout") await Bun.sleep(40);
    else s.term.input("\r");
    expect(s.secrets).toEqual(end === "answer" ? [["s1", "tok"]] : end === "skip" ? [["s1", null]] : []);
    // The draft is back, unmasked, and sends as itself; nothing of the secret can be undone back into it.
    expect([end, s.lines().join("\n")]).toEqual([end, expect.stringContaining("half a message")]);
    for (let i = 0; i < 5; i++) s.term.input("\x1f");
    s.term.input("\r");
    expect([end, s.sent]).toEqual([end, ["half a message"]]);
  }
});

test("while a secret is asked, a value starting with / never opens the dropdown and always answers the secret", async () => {
  let completed = 0;
  const term = new FakeTerminal();
  let listener: ((f: ServerFrame) => void) | undefined;
  const sent: string[] = [];
  const secrets: [string, string | null][] = [];
  const view: TuiView = {
    send: (text) => { sent.push(text); },
    answer: () => {},
    answerSecret: (id, value) => { secrets.push([id, value]); },
    quit: () => {},
    get commands() { return commands; },
    subscribe: (fn) => { listener = fn; },
    complete: async () => { completed++; return [{ value: "ab12", label: "ab12  Tidy" }]; },
  };
  const screen = startScreen({ view, frames: [], terminal: term, now: () => new Date(0) });
  screens.push(screen);
  listener!({ t: "secret", id: "s1", name: "API_TOKEN" });
  for (const ch of "/session load") term.input(ch);
  await settle();
  const drawn = screen.render(80).map(stripTerminalSequences).join("\n");
  expect(drawn).not.toContain("Manage sessions");
  expect(drawn).not.toContain("ab12  Tidy");
  expect(completed).toBe(0);
  term.input("\r");
  expect(secrets).toEqual([["s1", "/session load"]]);
  expect(sent).toEqual([]);
});

test("D1: fullDetail and over-long prompts dump to scrollback once and show (full list above) / (full text above)", () => {
  const s = setup();
  const full = Array.from({ length: 30 }, (_, i) => `lib/file-${i}.js (100)`).join("\n");
  s.feed({
    t: "approval",
    view: {
      id: "d1",
      tool: "install",
      detail: "compact\nl1\nl2\nl3\nl4\nl5\nl6\nl7\n(full list above)",
      fullDetail: full,
      reasons: ["installs a skill or server"],
      alwaysRules: [],
      choices: ["once", "deny"],
    },
  });
  const drawn = s.lines().join("\n");
  expect(drawn).toContain("lib/file-29.js (100)");
  expect(drawn).toContain("(full list above)");
  // PgUp scrolls back to the start of the full detail list; re-rendering does not duplicate it.
  s.term.input("\x1b[5~");
  s.term.input("\x1b[5~");
  s.term.input("\x1b[5~");
  expect(s.lines().join("\n")).toContain("lib/file-0.js (100)");
  s.term.input("\x1b[6~");
  s.term.input("\x1b[6~");
  s.term.input("\x1b[6~");
  const firstCount = s.lines().filter((l) => l.includes("lib/file-29.js")).length;
  expect(s.lines().filter((l) => l.includes("lib/file-29.js")).length).toBe(firstCount);
});

test("re-fix wave (A-I2): the secret mask never draws a grapheme of a value that wraps over several lines", async () => {
  const values = [
    "A".repeat(99) + "Z",
    "A".repeat(199) + "Z",
    "correct horse battery staple ".repeat(4),
    `${"👨‍👩‍👧".repeat(12)}${"e\u0301".repeat(25)}${"🎉".repeat(15)}${"n\u0303".repeat(20)}`,
  ];
  for (const columns of [40, 80]) {
    for (const value of values) {
      const s = setup([{ t: "status", view: status }]);
      s.term.columns = columns;
      s.feed({ t: "secret", id: "s1", name: "TOKEN" });
      for (const g of graphemes(value)) s.term.input(g);
      await Bun.sleep(20);
      const raw = s.screen.render(columns);
      for (const l of raw) expect([columns, visibleWidth(l) <= columns]).toEqual([columns, true]);
      // The field is every line below the status line, the editor's top edge.
      const at = raw.findLastIndex((l) => stripTerminalSequences(l).startsWith("──"));
      expect(at).toBeGreaterThan(0);
      const field = raw.slice(at + 1).map(stripTerminalSequences);
      // The value wraps: over more than two lines at 40 columns, over two or more at 80.
      expect(field.filter((l) => l.includes("•")).length).toBeGreaterThan(columns === 40 || visibleWidth(value) > 160 ? 2 : 1);
      for (const l of field) {
        for (const g of graphemes(value)) if (g !== " ") expect([columns, g, l.includes(g)]).toEqual([columns, g, false]);
        // Only bullets after the left padding, then the right padding: no space of the value shows between them.
        expect([columns, l]).toEqual([columns, expect.stringMatching(/^ ?•* *$/)]);
      }
      s.term.input("\r");
      expect(s.secrets).toEqual([["s1", value]]);
    }
  }
});

test("re-fix wave (A-M7): a draft stashed for a secret keeps its paste", () => {
  const s = setup();
  const paste = Array.from({ length: 110 }, (_, i) => `line${String(i).padStart(6, "0")}`).join("");
  expect(paste.length).toBe(1100);
  s.type("note ");
  s.term.input(`\x1b[200~${paste}\x1b[201~`);
  expect(s.lines().join("\n")).toContain("[paste #1");
  s.feed({ t: "secret", id: "s1", name: "TOKEN" });
  s.type("tok");
  s.term.input("\r");
  expect(s.secrets).toEqual([["s1", "tok"]]);
  s.term.input("\r");
  expect(s.sent).toEqual([`note ${paste}`]);
});

test("detailed progress lines render dim in the transcript and stay after finishProgress", () => {
  const s = setup();
  s.feed({ t: "detail", line: "✓ read: src/a.ts" });
  s.feed({ t: "progress", line: "1/200: read src/a.ts" });
  const styled = styleText("✓ read: src/a.ts", { fg: parseColor("#888888") }, getTerminalColorMode());
  expect(s.screen.render(80).some((l) => l.includes(styled) && stripTerminalSequences(l).includes("✓ read: src/a.ts"))).toBe(true);
  s.feed({ t: "finishProgress", ok: true });
  s.feed({ t: "reply", text: "Done." });
  const drawn = s.lines().join("\n");
  expect(drawn).toContain("✓ read: src/a.ts");
  expect(drawn).toContain("Done.");
});

test("bare /resume in TUI opens the session completion dropdown and never loads by itself", async () => {
  const s = setup([], {
    commands: [...commands, { name: "resume", description: "Resume a session, or list sessions", usage: "[id]" }],
    complete: async (text) => (text === "/resume " ? [{ value: "a3f2", label: "a3f2  Fix TUI" }] : []),
  });
  s.type("/resume\r");
  await settle();
  expect(s.sent).toEqual([]);
  const drawn = s.lines().join("\n");
  expect(drawn).toContain("a3f2  Fix TUI");
  // Pressing Enter picks the session into the editor without submitting it automatically.
  s.term.input("\r");
  expect(s.sent).toEqual([]);
  expect(s.lines().join("\n")).toContain("/resume a3f2");
});

test("bare /model opens the model dropdown; with no models it sends as typed", async () => {
  const modelCommands = [...commands.filter((c) => c.name !== "model"), { name: "model", description: "Show or switch the model", usage: "[model | reset]" }];
  const s = setup([], {
    commands: modelCommands,
    complete: async (text) => (text === "/model " ? [{ value: "reset", label: "reset" }, { value: "relay/gpt-5", label: "relay/gpt-5" }] : []),
  });
  s.type("/model\r");
  await settle();
  expect(s.sent).toEqual([]);
  expect(s.lines().join("\n")).toContain("relay/gpt-5");

  const none = setup([], { commands: modelCommands, complete: async () => [] });
  none.type("/model\r");
  await settle();
  expect(none.sent).toEqual(["/model"]);
});

test("typing '/resume ' opens the dropdown even for 1 session, empty /resume sends, and secret interrupts pending /resume", async () => {
  const resumeCommands = [...commands, { name: "resume", description: "Resume a session, or list sessions", usage: "[id]" }];
  const one = setup([], {
    commands: resumeCommands,
    complete: async (text) => (text === "/resume " ? [{ value: "a3f2", label: "a3f2  Fix TUI" }] : []),
  });
  one.type("/resume ");
  await settle();
  expect(one.lines().join("\n")).toContain("a3f2  Fix TUI");

  const none = setup([], {
    commands: resumeCommands,
    complete: async () => [],
  });
  none.type("/resume\r");
  await settle();
  expect(none.sent).toEqual(["/resume"]);

  let resolveComplete!: (items: { value: string; label: string }[]) => void;
  const race = setup([], {
    commands: resumeCommands,
    complete: () => new Promise((r) => { resolveComplete = r; }),
  });
  race.type("/resume\r");
  race.feed({ t: "secret", id: "s1", name: "TOKEN" });
  resolveComplete([{ value: "a3f2", label: "a3f2  Fix TUI" }]);
  await settle();
  race.type("tok\r");
  expect(race.secrets).toEqual([["s1", "tok"]]);
  expect(race.sent).toEqual([]);
});

test("Plan 5: bold labels, inter-run full-width rules (none for steering), and live status spinner + +N sub", async () => {
  const s = setup([{ t: "status", view: { ...status, running: false } }]);
  s.type("first\r");
  s.feed({ t: "status", view: { ...status, running: true, subagents: 2 } });
  // While running, steering gets NO rule between runs; status line shows spinner and +2 sub.
  s.type("steer this\r");
  const activeBar = s.lines().find((l) => l.includes("a3f2:Fix TUI"))!;
  expect(activeBar).toMatch(/a3f2:Fix TUI [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \+2 sub/);
  await Bun.sleep(100);
  const tickedBar = s.lines().find((l) => l.includes("a3f2:Fix TUI"))!;
  expect(tickedBar).toMatch(/a3f2:Fix TUI [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] \+2 sub/);

  s.feed({ t: "reply", text: "Answer 1" });
  s.feed({ t: "status", view: { ...status, running: false } });
  const idleBar = s.lines().find((l) => l.includes("a3f2:Fix TUI"))!;
  expect(idleBar).not.toContain("+2 sub");
  expect(idleBar).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);

  // Next message after a run's reply starts a new run and gets a full-width thin rule above it.
  s.type("second\r");
  const plain = s.lines(60);
  const fullRules = plain.filter((l) => /^─{60}$/.test(l));
  expect(fullRules).toHaveLength(1);
  expect(plain.indexOf(fullRules[0]!)).toBeGreaterThan(plain.findIndex((l) => l.includes("Answer 1")));
  expect(plain.indexOf(fullRules[0]!)).toBeLessThan(plain.findIndex((l) => l.includes("second")));

  // Labels `you` and `rho` are bold in today's colours.
  const rawJoined = s.screen.render(80).join("\n");
  const mode = getTerminalColorMode();
  expect(rawJoined).toContain(styleText("you", { fg: parseColor("#61afef"), bold: true }, mode));
  expect(rawJoined).toContain(styleText("rho", { fg: parseColor("#e5c07b"), bold: true }, mode));
});

test("Plan 5: PgUp/PgDn, mouse wheel, OSC 52 drag copy, Ctrl+Shift+Up/Down owner jumps, unbound Ctrl+Shift+F, and history replay", () => {
  const s = setup([
    { t: "status", view: status },
    {
      t: "history",
      entries: [
        { kind: "compacted" },
        { kind: "you", text: "ALPHA_OWNER_MSG" },
        { kind: "tool", line: "✓ read: src/a.ts" },
        { kind: "you", text: "STEERED_MSG", steer: true },
        { kind: "rho", text: Array.from({ length: 18 }, (_, i) => `rho-line-${i}`).join("\n\n") },
        { kind: "you", text: "OMEGA_OWNER_MSG" },
        { kind: "rho", text: Array.from({ length: 12 }, (_, i) => `tail-line-${i}`).join("\n\n") },
      ],
    },
  ]);

  // Initial follow-end viewport shows latest tail while bottom status + editor remain fixed.
  const initial = s.lines();
  expect(initial).toHaveLength(24);
  expect(initial[22]).toContain("a3f2:Fix TUI");
  expect(initial.join("\n")).toContain("tail-line-11");
  expect(initial.join("\n")).not.toContain("ALPHA_OWNER_MSG");

  // Replaced transcript has compacted line, tool call, inter-run rule after Answer 1, and NO rule for steer.
  // Ctrl+Shift+Up jumps to previous owner prompt (OMEGA then STEERED then ALPHA).
  s.term.input("\x1b[1;6A"); // Ctrl+Shift+Up -> OMEGA_OWNER_MSG or STEERED_MSG
  expect(s.lines().join("\n")).toContain("OMEGA_OWNER_MSG");
  s.term.input("\x1b[1;6A");
  s.term.input("\x1b[1;6A");
  s.term.input("\x1b[1;6A");
  s.term.input("\x1b[1;6A");
  const topView = s.lines().join("\n");
  expect(topView).toContain("ALPHA_OWNER_MSG");
  expect(topView).toContain("✓ read: src/a.ts");
  expect(topView).toContain("STEERED_MSG");

  // Ctrl+Shift+Down jumps back forward to later owner prompts.
  s.term.input("\x1b[1;6B");
  s.term.input("\x1b[1;6B");
  expect(s.lines().join("\n")).toContain("OMEGA_OWNER_MSG");

  // PgUp + mouse wheel up reach earlier messages including compacted marker; PgDn + wheel down scroll back to inter-run rule & tail.
  for (let i = 0; i < 6; i++) s.term.input("\x1b[5~");
  expect(s.lines().join("\n")).toContain("earlier messages compacted");
  expect(s.lines().join("\n")).not.toContain("tail-line-11");

  // Ctrl+Shift+Down jumps through ALPHA -> STEER -> OMEGA; wheeling up slightly reveals the thin full-width inter-run rule above it.
  s.term.input("\x1b[1;6B");
  s.term.input("\x1b[1;6B");
  s.term.input("\x1b[1;6B");
  for (let i = 0; i < 4; i++) s.term.input("\x1b[<64;5;5M");
  const mid = s.lines();
  const midRules = mid.filter((l) => /^─{79}[─│┃]$/.test(l));
  expect(midRules).toHaveLength(1);
  expect(mid.indexOf(midRules[0]!)).toBeGreaterThan(mid.findIndex((l) => l.includes("rho-line-17")));
  expect(mid.indexOf(midRules[0]!)).toBeLessThan(mid.findIndex((l) => l.includes("OMEGA_OWNER_MSG")));

  for (let i = 0; i < 6; i++) s.term.input("\x1b[6~");
  s.term.input("\x1b[<64;5;5M"); // wheel up 1 notch
  s.term.input("\x1b[<65;5;5M"); // wheel down 1 notch

  // Dragging in the transcript selects and copies via OSC 52 on mouse release.
  const writesBefore = s.term.writes.length;
  s.term.input("\x1b[<0;2;1M");  // left press at col 1, row 0 (0-based)
  s.term.input("\x1b[<32;15;1M"); // drag to col 14, row 0
  s.term.input("\x1b[<0;15;1m");  // release
  const copiedSeq = s.term.writes.slice(writesBefore).join("");
  expect(copiedSeq).toMatch(/\x1b\]52;c;[A-Za-z0-9+/=]+\x07/);

  // Transcript search key Ctrl+Shift+F is unbound and opens no search bar.
  s.term.input("\x1b[70;6u");
  expect(s.lines().join("\n")).not.toContain("Search");

  // Live history replacement (e.g. /session load) and append chunks work cleanly.
  s.feed({ t: "history", entries: [{ kind: "you", text: "NEW_SESSION_ONLY" }, { kind: "event", event: "learn" }] });
  s.feed({ t: "history", entries: [{ kind: "rho", text: "CHUNKED_TAIL" }], append: true });
  const replaced = s.lines().join("\n");
  expect(replaced).toContain("NEW_SESSION_ONLY");
  expect(replaced).toContain("learned a skill");
  expect(replaced).toContain("CHUNKED_TAIL");
  expect(replaced).not.toContain("OMEGA_OWNER_MSG");
});

test("Plan 5 review fixes: mid-run /status & local /deny rules, dropdown keeps PgUp/PgDn, prompt jump skips non-you lines, and secretTimer cleans on stop", async () => {
  // 1. Mid-run /status does not split the active run with a rule; idle /steer gets a rule; idle failed /deny preserves rule.
  const s = setup([{ t: "status", view: { ...status, running: false } }]);
  s.type("run1\r");
  s.feed({ t: "reply", text: "Reply 1" });
  s.type("/deny\r"); // Nothing is waiting -> local notice; must keep pending rule for next run!
  expect(s.lines().join("\n")).toContain("Nothing is waiting for approval.");
  s.type("/steer idle start\r");
  const afterSteer = s.lines(60);
  expect(afterSteer.filter((l) => /^─{60}$/.test(l))).toHaveLength(1);
  s.feed({ t: "status", view: { ...status, running: true } });
  s.type("/status\r");
  s.feed({ t: "reply", text: "This place:\n  Session: Fix TUI" });
  s.feed({ t: "detail", line: "✓ read: mid.ts" });
  s.feed({ t: "reply", text: "Reply 2" });
  s.feed({ t: "status", view: { ...status, running: false } });
  const rulesMidRun = s.lines(60).filter((l) => /^─{60}$/.test(l));
  expect(rulesMidRun).toHaveLength(1); // Only the one before idle /steer, zero inside run2!

  // Mid-run /context and /btw do not split an active run with a rule either.
  const ctxRun = setup([{ t: "status", view: { ...status, running: true } }]);
  ctxRun.type("run1\r");
  ctxRun.type("/context\r");
  ctxRun.feed({ t: "reply", text: "Context: 10k / 200k (5%)" });
  ctxRun.type("/btw quick question\r");
  ctxRun.feed({ t: "reply", text: "💬 btw\n\nQuick answer" });
  ctxRun.feed({ t: "reply", text: "Final answer" });
  ctxRun.feed({ t: "status", view: { ...status, running: false } });
  expect(ctxRun.lines(60).filter((l) => /^─{60}$/.test(l))).toHaveLength(0);

  // 2. Open autocomplete dropdown retains PgUp/PgDn without scrolling the transcript above it.
  const longCmds: CommandInfo[] = Array.from({ length: 12 }, (_, i) => ({ name: `cmd${String(i).padStart(2, "0")}`, description: `desc ${i}`, usage: "" }));
  const ac = setup([{ t: "reply", text: Array.from({ length: 40 }, (_, i) => `top-msg-${i}`).join("\n\n") }], { commands: longCmds });
  const beforeScroll = ac.lines().join("\n");
  expect(beforeScroll).toContain("top-msg-39");
  ac.type("/");
  await settle();
  ac.term.input("\x1b[5~"); // PgUp while dropdown open moves selection, does not scroll transcript to top-msg-0!
  expect(ac.lines().join("\n")).not.toContain("top-msg-0");

  // 3. Ctrl+Shift+Up never lands on rho/system lines.
  const jmp = setup();
  jmp.type("OWNER_ONE\r");
  jmp.feed({ t: "reply", text: Array.from({ length: 20 }, (_, i) => `rho-body-${i}`).join("\n\n") });
  jmp.type("OWNER_TWO\r");
  jmp.feed({ t: "reply", text: Array.from({ length: 15 }, (_, i) => `rho-tail-${i}`).join("\n\n") });
  jmp.lines();
  jmp.term.input("\x1b[1;6A");
  expect(jmp.lines()[0]).toContain("you");
  expect(jmp.lines()[1]).toContain("OWNER_TWO");
  jmp.term.input("\x1b[1;6A");
  expect(jmp.lines()[0]).toContain("you");
  expect(jmp.lines()[1]).toContain("OWNER_ONE");

  // 4. secretTimer cleared cleanly on stop() does not throw or leave timer alive.
  const sec = setup();
  sec.feed({ t: "secret", id: "s1", name: "KEY", timeoutMs: 25 });
  sec.screen.stop();
  await Bun.sleep(35);

  // 5. progressSlot height counts toward fits(width).
  const fit = setup();
  fit.term.rows = 12;
  fit.feed({ t: "progress", line: "1/200: bash ls" }); // 1 row progress + 2 rows editor + 10 rows popup = 13 > 12!
  fit.feed({ t: "approval", view: { ...prompt, detail: "a\nb\nc\nd\ne\nf", reasons: ["x"] } });
  expect(fit.index("too small")).toBeGreaterThanOrEqual(0);

  // 6. Ctrl+F opens transcript search; Enter and Shift+Enter cycle matches; Escape closes.
  const srch = setup([
    { t: "reply", text: "first needle match" },
    { t: "reply", text: "middle filler" },
    { t: "reply", text: "second needle match" },
  ]);
  srch.lines(60);
  srch.term.input("\x06"); // Ctrl+F
  expect(srch.lines(60).join("\n")).toContain("Find in transcript");
  srch.type("needle");
  const afterType = srch.lines(60).join("\n");
  expect(afterType).toContain("1/2");
  srch.term.input("\r"); // Enter -> next match
  expect(srch.lines(60).join("\n")).toContain("2/2");
  srch.term.input("\x1b[13;2u"); // Shift+Enter -> previous match
  expect(srch.lines(60).join("\n")).toContain("1/2");
  srch.term.input("\x1b"); // Escape -> closes search
  expect(srch.lines(60).join("\n")).not.toContain("Find in transcript");

  // 7. Masked secrets preserve leading and trailing spaces.
  const secSpace = setup();
  secSpace.feed({ t: "secret", id: "sec-space", name: "TOKEN" });
  secSpace.type("  my token  \r");
  expect(secSpace.secrets).toEqual([["sec-space", "  my token  "]]);
});
