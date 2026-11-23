import { afterEach, expect, test } from "bun:test";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import type { ApprovalView, StatusView } from "../src/gateway/platform.ts";
import { log } from "../src/log.ts";
import type { ServerFrame } from "../src/tui/protocol.ts";
import type { CommandInfo } from "../src/gateway/platform.ts";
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

const commands: CommandInfo[] = [
  { name: "deny", description: "Deny the pending call", usage: "[id]" },
  { name: "model", description: "Show or switch the model", usage: "[model]" },
  { name: "session", description: "Manage sessions", usage: "<load|list>" },
];

function setup(frames: ServerFrame[] = [], o: { commands?: CommandInfo[] } = {}) {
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
  expect(s.answers).toEqual([]);
  s.clock.t = 1200;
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
  s.clock.t = 1499;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  // The Enter at 1499 restarted the arm.
  s.clock.t = 1900;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 2400;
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
  s.type("/approval Always");
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  expect(s.sent).toEqual([]);
  expect(s.index("Always is not offered for this prompt.")).toBeGreaterThanOrEqual(0);
});

test("with no prompt shown, /approval and /deny are sent as typed", () => {
  const s = setup();
  s.type("/deny");
  s.term.input("\r");
  s.type("/approval session");
  s.term.input("\r");
  expect(s.sent).toEqual(["/deny", "/approval session"]);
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
    const s = afterSend();
    // Legacy terminals repeat a plain \r; kitty ones say it is a repeat. 3 s at 33 ms.
    for (let ms = 33; ms <= 3000; ms += 33) {
      s.clock.t = 1000 + ms;
      s.term.input(repeat);
    }
    expect(s.answers).toEqual([]);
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
  s.clock.t = 1000;
  s.term.input("\r");
  s.term.rows = 24;
  s.clock.t = 1050;
  s.term.input("\r");
  expect(s.answers).toEqual([]);
  s.clock.t = 1600;
  s.term.input("\r");
  expect(s.answers).toEqual([["p1", "once"]]);
});

test("a deliberate Enter answers 500 ms after the send", () => {
  const s = afterSend();
  s.clock.t = 1600;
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
  expect(editorLine).toContain("\x1b_pi:");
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
