import { describe, expect, test } from "bun:test";
import type { PlanStep } from "../../src/store/db.ts";
import { capGoalText, foldPlan, goalLine, GOAL_TEXT_CAP, todoText } from "../../src/utils/todo-view.ts";

describe("todo view", () => {
  test("folds done steps and caps the folded step list at four lines", () => {
    const plan: PlanStep[] = [
      { text: "a", status: "done" },
      { text: "b", status: "in_progress" },
      { text: "c", status: "pending" },
      { text: "d", status: "pending" },
      { text: "e", status: "pending" },
    ];
    const fold = foldPlan(plan)!;
    expect(fold).toEqual({
      done: 1,
      total: 5,
      lines: [
        { kind: "done", count: 1 },
        { kind: "active", text: "b" },
        { kind: "pending", text: "c" },
        { kind: "pending", text: "d" },
      ],
      more: 1,
      allDone: false,
    });
    expect(todoText(fold)).toEqual([
      "TODO · 1/5",
      "├─ ✓ 1 done",
      "├─ ■ b",
      "├─ □ c",
      "└─ □ d (+1)",
    ]);
  });

  test("uses the final branch for a single in-progress step", () => {
    const fold = foldPlan([{ text: "only", status: "in_progress" }])!;
    expect(todoText(fold)).toEqual(["TODO · 0/1", "└─ ■ only"]);
  });

  test("renders an all-done plan as one line", () => {
    const fold = foldPlan(Array.from({ length: 3 }, (_, i) => ({ text: String(i), status: "done" as const })))!;
    expect(fold.allDone).toBe(true);
    expect(todoText(fold)).toEqual(["✓ TODO 3/3"]);
  });

  test("treats an absent or empty plan as no plan", () => {
    expect(foldPlan(undefined)).toBeUndefined();
    expect(foldPlan([])).toBeUndefined();
  });

  test("keeps each step on one control-free line", () => {
    const fold = foldPlan([{ text: "one\ntwo\r\nthree\u0000\u202efour", status: "pending" }])!;
    expect(todoText(fold)).toEqual(["TODO · 0/1", "└─ □ one two threefour"]);
  });

  test("formats active and non-active goals", () => {
    expect(goalLine({ round: 3, maxRounds: 20, status: "active", text: "ship it" }, 80)).toBe("🎯 3/20 · ship it");
    expect(goalLine({ round: 3, maxRounds: 0, status: "active", text: "…" }, 80)).toBe("🎯 3/∞ · …");
    expect(goalLine({ round: 3, maxRounds: 20, status: "paused", text: "ship it" }, 80)).toBe("🎯 3/20 (paused) · ship it");
    expect(goalLine({ round: 3, maxRounds: 20, status: "active" }, 80)).toBe("🎯 3/20");
    expect(goalLine(undefined, 80)).toBeUndefined();
  });

  test("cuts the goal line to its display width", () => {
    const line = goalLine({ round: 3, maxRounds: 0, status: "active", text: "x".repeat(2000) }, 20)!;
    expect([...line].length).toBeLessThanOrEqual(20);
    expect(line.endsWith("…")).toBe(true);
  });

  test("caps status goal text at 500 characters including the ellipsis", () => {
    const capped = capGoalText("x".repeat(2000));
    expect(GOAL_TEXT_CAP).toBe(500);
    expect(capped.length).toBe(500);
    expect(capped.endsWith("…")).toBe(true);
    expect(capGoalText("short")).toBe("short");
  });
});

describe("cutting never splits a character", () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
  test("capGoalText counts characters, not UTF-16 units", () => {
    const capped = capGoalText("😀".repeat(600));
    expect(lone.test(capped)).toBe(false);
    expect([...capped].length).toBe(GOAL_TEXT_CAP);
  });

  test("goalLine cuts emoji text whole", () => {
    for (let width = 8; width < 20; width++) {
      const line = goalLine({ round: 1, maxRounds: 5, status: "active", text: "😀".repeat(40) }, width)!;
      expect(lone.test(line)).toBe(false);
      expect([...line].length).toBeLessThanOrEqual(width);
    }
  });
});
