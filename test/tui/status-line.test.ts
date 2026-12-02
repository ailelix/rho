import { expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { StatusView } from "../../src/gateway/platform.ts";
import { compactCount, statusLine } from "../../src/tui/screen/status-line.ts";

const view = {
  session: { short: "a3f2", title: "Fix TUI" },
  model: "openai/gpt-5.5",
  contextTokens: 12_345 as number | null,
  contextWindow: 200_000 as number | null,
};
const at = new Date(2026, 10, 22, 14, 5);

test("compactCount", () => {
  expect([950, 1000, 12_345, 200_000, 999_950, 1_000_000, 1_500_000].map(compactCount)).toEqual([
    "950",
    "1k",
    "12.3k",
    "200k",
    "1M",
    "1M",
    "1.5M",
  ]);
});

test("the line is exactly the width, session left, model, context and clock right", () => {
  const line = statusLine(view, 70, at);
  expect(line.startsWith("── a3f2:Fix TUI ")).toBe(true);
  expect(line.endsWith(" gpt-5.5 · 12.3k/200k · 14:05 ──")).toBe(true);
  expect(visibleWidth(line)).toBe(70);
});

test("no session shows new session", () => {
  const line = statusLine({ ...view, session: undefined }, 70, at);
  expect(line.startsWith("── new session ")).toBe(true);
});

test("no status yet shows the clock alone", () => {
  const line = statusLine(undefined, 40, at);
  expect(line.startsWith("── new session ")).toBe(true);
  expect(line.endsWith(" 14:05 ──")).toBe(true);
  expect(visibleWidth(line)).toBe(40);
});

test("unknown use shows ?", () => {
  expect(statusLine({ ...view, contextTokens: null }, 70, at)).toContain("?/200k");
});

test("the title is cut first, then the model", () => {
  const long = { ...view, session: { short: "a3f2", title: "A long title here" } };
  const full = visibleWidth("── a3f2:A long title here  gpt-5.5 · 12.3k/200k · 14:05 ──") + 1;
  const a = statusLine(long, full - 4, at);
  expect(a).toContain("…");
  expect(a).toContain(" gpt-5.5 ");
  expect(visibleWidth(a)).toBe(full - 4);

  // "a3f2:…" plus the whole right side needs 43 columns; below that the model is cut.
  const b = statusLine(long, 40, at);
  expect(visibleWidth(b)).toBe(40);
  expect(b).toContain("a3f2:…");
  expect(b).toContain(" gpt… ");
  expect(b).not.toContain("gpt-5.5");
  for (const l of [a, b]) {
    expect(l).toContain("12.3k/200k");
    expect(l).toContain("14:05");
  }
});

test("a CJK title truncates by display width", () => {
  const cjk = { ...view, session: { short: "a3f2", title: "修复终端界面的状态栏显示问题" } };
  const line = statusLine(cjk, 50, at);
  expect(visibleWidth(line)).toBe(50);
  expect(line).toContain("a3f2:修");
  expect(line).not.toContain("�");
});

test("the clock is local HH:MM, 24-hour", () => {
  expect(statusLine(view, 70, new Date(2026, 10, 22, 9, 5))).toContain("09:05");
});

test("a style wraps the parts without changing the width", () => {
  const style = { rule: (s: string) => `<${s}>`, session: (s: string) => `[${s}]`, dim: (s: string) => `(${s})` };
  const line = statusLine(view, 70, at, style);
  expect(line).toContain("[a3f2:Fix TUI]");
  expect(visibleWidth(line.replace(/[<>[\]()]/g, ""))).toBe(70);
});

test("escape codes in a title or model are shown, not obeyed", () => {
  const evil = { ...view, session: { short: "a3f2", title: "Fix\x1b]52;c;ZXZpbA==\x07 \x1b[8mTUI" }, model: "p/m\x1b[2J" };
  const line = statusLine(evil, 80, at);
  expect(line).not.toContain("\x1b");
  expect(line).not.toContain("\x07");
  expect(visibleWidth(line)).toBe(80);
  // A style adds its own escapes; only those remain.
  const styled = statusLine(evil, 80, at, { rule: (s) => `\x1b[2m${s}\x1b[0m`, session: (s) => s, dim: (s) => s });
  expect(styled.replaceAll("\x1b[2m", "").replaceAll("\x1b[0m", "")).not.toContain("\x1b");
});

test("a plan shows its step count and in-progress step before the counts", () => {
  const view = { session: { short: "a3f9", title: "Tidy" }, model: "p/a", contextTokens: 5, contextWindow: 100, plan: [
    { text: "look", status: "done" }, { text: "write the report", status: "in_progress" },
  ] } as StatusView;
  const line = statusLine(view, 80, new Date("2026-11-22T08:00:00"));
  expect(line).toContain("2/2 write the report");
  expect(line).toContain(" · 5/100 · 08:00");
});

test("a plan with no in-progress step shows only the counts; a long step is cut", () => {
  const none = statusLine({ model: "p/a", contextTokens: null, contextWindow: null, plan: [{ text: "a", status: "pending" }] } as StatusView, 80, new Date());
  expect(none).not.toContain("1/1");
  const long = statusLine({ session: { short: "a3f9", title: "T" }, model: "p/a", contextTokens: 1, contextWindow: 2, plan: [
    { text: "x".repeat(200), status: "in_progress" },
  ] } as StatusView, 60, new Date());
  expect(long).toContain("…");
  expect(long.length).toBeLessThanOrEqual(70);
});

test("a command's subagent shows activity at a place with no session", () => {
  const { session: _s, ...bare } = view;
  const line = statusLine({ ...bare, running: true, subagents: 1 }, 70, at, undefined, "⠼");
  expect(line).toContain("new session ⠼ +1 sub ");
});

test("Plan 5: spinner and +N sub appear only while attached session is running", () => {
  const idle = statusLine({ ...view, running: false, subagents: 2 }, 70, at);
  expect(idle).toContain("a3f2:Fix TUI ");
  expect(idle).not.toContain("+2 sub");
  expect(idle).not.toContain("⠙");

  const active = statusLine({ ...view, running: true }, 70, at, undefined, "⠹");
  expect(active).toContain("a3f2:Fix TUI ⠹ ");
  expect(active).not.toContain("sub");
  expect(visibleWidth(active)).toBe(70);

  const subs = statusLine({ ...view, running: true, subagents: 2 }, 70, at, undefined, "⠼");
  expect(subs).toContain("a3f2:Fix TUI ⠼ +2 sub ");
  expect(visibleWidth(subs)).toBe(70);

  // Narrow + escape codes in short id/title are visible, never obeyed, keeping exact width.
  const narrow = statusLine({ session: { short: "a3f2\x1b[31m", title: "修复很长很长的标题" }, model: "openai/gpt-5.5", contextTokens: 100, contextWindow: 1000, running: true, subagents: 1 }, 45, at, undefined, "⠋");
  expect(narrow).not.toContain("\x1b[31m");
  expect(visibleWidth(narrow)).toBe(45);
});

test("/goal shows target and round on the status line", () => {
  const active = statusLine({ ...view, goal: { round: 2, maxRounds: 20, status: "active" } }, 80, at);
  expect(active).toContain("🎯 2/20");
  expect(visibleWidth(active)).toBe(80);

  const unlimitedPaused = statusLine({ ...view, goal: { round: 4, maxRounds: 0, status: "paused" } }, 80, at);
  expect(unlimitedPaused).toContain("🎯 4 (paused)");
  expect(visibleWidth(unlimitedPaused)).toBe(80);
});
