import { describe, expect, test } from "bun:test";
import { openDb, PlanStore, type PlanStep } from "../../src/store/db.ts";
import { planProblem, planSlot, updatePlanTool } from "../../src/engine/plan.ts";

import type { AgentToolResult } from "@earendil-works/pi-coding-agent";

function textOf(r: AgentToolResult<unknown>): string {
  return r.content.map((p) => ("text" in p ? p.text : "")).join("");
}

function harness(steps: PlanStep[] = []) {
  const store = new PlanStore(openDb(":memory:"));
  if (steps.length) store.set("s", steps);
  const tool = updatePlanTool({ get: () => store.get("s"), set: (s) => store.set("s", s) });
  const run = (next: { text: string; status: string }[]) =>
    tool.execute("id", { steps: next as PlanStep[] }, undefined, undefined, undefined as never);
  return { store, run, textOf };
}

describe("update_plan", () => {
  test("a plan replaces what was there", async () => {
    const { store, run } = harness([{ text: "old", status: "done" }]);
    await run([{ text: "new", status: "in_progress" }, { text: "next", status: "pending" }]);
    expect(store.get("s")).toEqual([{ text: "new", status: "in_progress" }, { text: "next", status: "pending" }]);
  });

  test("two in_progress with a non-done step is refused", async () => {
    const { store, run } = harness();
    const r = await run([{ text: "a", status: "in_progress" }, { text: "b", status: "in_progress" }, { text: "c", status: "pending" }]);
    expect(textOf(r)).toBe('Plan not saved: give one step "in_progress" or mark the others done.');
    expect(r.isError).toBe(true);
    expect(store.get("s")).toBeUndefined();
  });

  test("one in_progress alone, all done, and all pending are each fine", () => {
    expect(planProblem([{ text: "a", status: "in_progress" }])).toBeUndefined();
    expect(planProblem([{ text: "a", status: "done" }, { text: "b", status: "done" }])).toBeUndefined();
    expect(planProblem([{ text: "a", status: "pending" }, { text: "b", status: "pending" }])).toBeUndefined();
  });

  test("a 201-character step is refused; 200 passes", () => {
    expect(planProblem([{ text: "x".repeat(201), status: "pending" }])).toBe("steps are at most 200 characters.");
    expect(planProblem([{ text: "x".repeat(200), status: "pending" }])).toBeUndefined();
  });

  test("update_plan([]) deletes; 51 steps is refused", async () => {
    const { store, run } = harness([{ text: "gone", status: "pending" }]);
    const r = await run([]);
    expect(textOf(r)).toBe("Plan saved.");
    expect(store.get("s")).toBeUndefined();
    const fifty = Array.from({ length: 50 }, () => ({ text: "x", status: "pending" }));
    expect(textOf(await run(fifty))).toBe("Plan saved.");
    const big = await run([...fifty, { text: "x", status: "pending" }]);
    expect(textOf(big)).toBe("Plan not saved: at most 50 steps.");
    expect(big.isError).toBe(true);
    expect(store.get("s")).toHaveLength(50);
  });

  test("a cron session's plan is never stored", () => {
    const store = new PlanStore(openDb(":memory:"));
    const slot = planSlot(store, "cron-1", false);
    slot.set([{ text: "a", status: "pending" }]);
    expect(slot.get()).toEqual([{ text: "a", status: "pending" }]);
    expect(store.get("cron-1")).toBeUndefined();
    const kept = planSlot(store, "s1", true);
    kept.set([{ text: "a", status: "pending" }]);
    expect(store.get("s1")).toEqual([{ text: "a", status: "pending" }]);
  });
});
