import { describe, expect, test } from "bun:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseModelRef } from "../../src/models/ref.ts";
import { formatGoalVerdict, goalJudgePrompt, parseGoalVerdict, RoleGoalJudge } from "../../src/reflect/goal.ts";
import { buildView } from "../../src/reflect/view.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const runtime = {
  getModel: (provider: string, id: string) => ({ provider, id, name: id, api: "x", input: ["text"] }),
} as unknown as ModelRuntime;

describe("parseGoalVerdict", () => {
  test("parses DONE with markdown or trailing commentary", () => {
    expect(parseGoalVerdict("DONE")).toEqual({ kind: "done" });
    expect(parseGoalVerdict("  **DONE.** Everything is verified.")).toEqual({ kind: "done" });
  });

  test("parses CONTINUE and BLOCKED with colons, dashes, code fences, and multi-line notes", () => {
    expect(parseGoalVerdict("CONTINUE: fix 2 failing unit tests")).toEqual({
      kind: "continue",
      left: "fix 2 failing unit tests",
    });
    expect(parseGoalVerdict("```text\nCONTINUE — run tsc\nand commit\n```")).toEqual({
      kind: "continue",
      left: "run tsc and commit",
    });
    expect(parseGoalVerdict("> BLOCKED - missing API credentials")).toEqual({
      kind: "blocked",
      need: "missing API credentials",
    });
  });

  test("skips brief preamble before a verdict line and pauses safely when unrecognized", () => {
    expect(parseGoalVerdict("Let's check.\nDONE")).toEqual({ kind: "done" });
    expect(parseGoalVerdict("Everything looks interesting maybe?").kind).toBe("blocked");
    expect(parseGoalVerdict("").kind).toBe("blocked");
  });

  test("formatGoalVerdict formats every variant cleanly", () => {
    expect(formatGoalVerdict({ kind: "done" })).toBe("DONE");
    expect(formatGoalVerdict({ kind: "continue", left: "run tests" })).toBe("CONTINUE run tests");
    expect(formatGoalVerdict({ kind: "blocked", need: "need token" })).toBe("BLOCKED need token");
  });
});

describe("RoleGoalJudge", () => {
  const sampleView = buildView({
    ownerText: "ship /goal",
    reply: "Implemented feature and ran tests.",
    items: [{ tool: "bash", args: { command: "bun test" }, result: "1800 pass" }],
    turns: 2,
    maxChars: 4000,
    withheld: [],
  });

  test("uses reflect ref when configured, otherwise falls back to session ref and records usage", async () => {
    const usageEvents: { role: string | null; source: string; tokens: number }[] = [];
    let seenModel = "";
    let seenPrompt = "";

    const reply = (text: string) => ({
      ...fauxAssistantMessage(text),
      usage: {
        input: 100,
        output: 12,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 112,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.002 },
      },
    });

    const judgeWithReflect = new RoleGoalJudge(
      runtime,
      parseModelRef("p/reflect-m"),
      async (model, ctx) => {
        seenModel = `${model.provider}/${model.id}`;
        seenPrompt = JSON.stringify(ctx.messages);
        return reply("CONTINUE add integration test");
      },
      1000,
      quiet,
      (ev) => usageEvents.push({ role: ev.role ?? null, source: ev.source, tokens: ev.usage.totalTokens }),
    );
    const v1 = await judgeWithReflect.judge({
      goal: { text: "finish /goal", round: 1, maxRounds: 20, elapsedMs: 120_000, maxHours: 4 },
      view: sampleView,
      fallbackRef: parseModelRef("a/primary"),
      sessionId: "sess-1",
    });
    expect(v1).toEqual({ kind: "continue", left: "add integration test" });
    expect(seenModel).toBe("p/reflect-m");
    expect(seenPrompt).toContain("Goal: finish /goal");
    expect(seenPrompt).toContain("Progress: round 1/20, elapsed 2m (budget 4h)");

    const judgeFallback = new RoleGoalJudge(
      runtime,
      undefined,
      async (model) => {
        seenModel = `${model.provider}/${model.id}`;
        return reply("DONE");
      },
      1000,
      quiet,
      (ev) => usageEvents.push({ role: ev.role ?? null, source: ev.source, tokens: ev.usage.totalTokens }),
    );
    const v2 = await judgeFallback.judge({
      goal: { text: "finish /goal", round: 2, maxRounds: 0, elapsedMs: 60_000, maxHours: 0 },
      view: sampleView,
      fallbackRef: parseModelRef("a/primary"),
      sessionId: "sess-1",
    });
    expect(v2).toEqual({ kind: "done" });
    expect(seenModel).toBe("a/primary");
    expect(usageEvents).toEqual([
      { role: "reflect", source: "reflect", tokens: 112 },
      { role: "default", source: "reflect", tokens: 112 },
    ]);
  });

  test("goalJudgePrompt renders unlimited when maxRounds/maxHours are 0", () => {
    const prompt = goalJudgePrompt(
      { text: "monitor", round: 3, maxRounds: 0, elapsedMs: 300_000, maxHours: 0 },
      sampleView,
    );
    expect(prompt).toContain("round 3/unlimited, elapsed 5m (budget unlimited)");
  });

  test("model failure pauses safely as blocked instead of throwing", async () => {
    const judge = new RoleGoalJudge(
      runtime,
      undefined,
      async () => {
        throw new Error("provider outage");
      },
      1000,
      quiet,
    );
    const v = await judge.judge({
      goal: { text: "x", round: 1, maxRounds: 5, elapsedMs: 0, maxHours: 1 },
      view: sampleView,
      fallbackRef: parseModelRef("a/primary"),
    });
    expect(v.kind).toBe("blocked");
    if (v.kind === "blocked") expect(v.need).toContain("provider outage");
  });
});
