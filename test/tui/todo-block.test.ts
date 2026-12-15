import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { todoBlockLines } from "../../src/tui/screen/todo-block.ts";
import type { StatusStyle } from "../../src/tui/screen/status-line.ts";

const plain: StatusStyle = { rule: (s) => s, session: (s) => s, dim: (s) => s };

describe("TUI todo block", () => {
  test("renders a plan followed by its goal line", () => {
    expect(todoBlockLines({
      model: "p/a",
      contextTokens: null,
      contextWindow: null,
      plan: [
        { text: "a", status: "done" },
        { text: "b", status: "in_progress" },
        { text: "c", status: "pending" },
      ],
      goal: { round: 3, maxRounds: 20, status: "active", text: "ship it" },
    }, 80, plain)).toEqual([
      "TODO · 1/3",
      "├─ ✓ 1 done",
      "├─ ■ b",
      "└─ □ c",
      "🎯 3/20 · ship it",
    ]);
  });

  test("renders nothing without a plan or goal", () => {
    expect(todoBlockLines(undefined, 80, plain)).toEqual([]);
    expect(todoBlockLines({ model: "p/a", contextTokens: null, contextWindow: null }, 80, plain)).toEqual([]);
  });

  test("hides an all-done plan while retaining its goal", () => {
    expect(todoBlockLines({
      model: "p/a",
      contextTokens: null,
      contextWindow: null,
      plan: [{ text: "done", status: "done" }],
      goal: { round: 1, maxRounds: 20, status: "paused", text: "ship it" },
    }, 80, plain)).toEqual(["🎯 1/20 (paused) · ship it"]);
  });

  test("cuts every line to the terminal width", () => {
    const lines = todoBlockLines({
      model: "p/a",
      contextTokens: null,
      contextWindow: null,
      plan: [{ text: "x".repeat(100), status: "in_progress" }],
      goal: { round: 3, maxRounds: 20, status: "active", text: "y".repeat(100) },
    }, 30, plain);
    expect(lines).toHaveLength(3);
    for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(30);
  });
});
