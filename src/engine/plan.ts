import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { PlanStep, PlanStore } from "../store/db.ts";

const MAX_STEP = 200;
const MAX_STEPS = 50;

const params = Type.Object({
  steps: Type.Array(Type.Object({
    text: Type.String({ description: "One step, at most 200 characters" }),
    status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("done")]),
  }), { description: "The whole plan, replacing what was there; at most one step in_progress" }),
});

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

/** Why the plan cannot be saved as given, or undefined when it can. */
export function planProblem(steps: { text: string; status: string }[]): string | undefined {
  if (steps.length > MAX_STEPS) return `at most ${MAX_STEPS} steps.`;
  const inProgress = steps.filter((s) => s.status === "in_progress").length;
  if (inProgress > 1 && steps.some((s) => s.status !== "done")) return 'give one step "in_progress" or mark the others done.';
  if (steps.some((s) => s.text.length > MAX_STEP)) return `steps are at most ${MAX_STEP} characters.`;
  return undefined;
}

/** `update_plan`: replaces the session's plan. The whole list arrives every time; an empty list clears it. */
export function updatePlanTool(o: { get(): PlanStep[] | undefined; set(steps: PlanStep[]): void }): ToolDefinition<typeof params> {
  return {
    name: "update_plan",
    label: "Update the plan",
    description: "Replace the plan of steps for the current work. The owner sees it in the progress line and /session info.",
    parameters: params,
    async execute(_id, args, _signal, _onUpdate, _ctx) {
      const problem = planProblem(args.steps);
      if (problem) return result(`Plan not saved: ${problem}`, true);
      o.set(args.steps as PlanStep[]);
      return result("Plan saved.");
    },
  };
}

/** Where a session's plan lives: the store for a stored session, memory alone for cron and subagent sessions. */
export function planSlot(plans: PlanStore, sessionId: string, persist: boolean): { get(): PlanStep[] | undefined; set(steps: PlanStep[]): void } {
  if (persist) return { get: () => plans.get(sessionId), set: (steps) => plans.set(sessionId, steps) };
  let mine: PlanStep[] | undefined;
  return { get: () => mine, set: (steps) => { mine = steps.length ? steps : undefined; } };
}
