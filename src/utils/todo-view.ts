import { stripControls } from "./tool-format.ts";

type PlanStepLike = { text: string; status: "pending" | "in_progress" | "done" };
type GoalView = { round: number; maxRounds: number; status: string; text?: string };

export type TodoLine = { kind: "done"; count: number } | { kind: "active"; text: string } | { kind: "pending"; text: string };

export interface TodoFold {
  done: number;
  total: number;
  lines: TodoLine[];
  more: number;
  allDone: boolean;
}

export const GOAL_TEXT_CAP = 500;

export function capGoalText(text: string): string {
  return text.length > GOAL_TEXT_CAP ? `${text.slice(0, GOAL_TEXT_CAP - 1)}…` : text;
}

export function foldPlan(plan: readonly PlanStepLike[] | undefined, maxLines = 4): TodoFold | undefined {
  if (!plan?.length) return undefined;
  const done = plan.filter((step) => step.status === "done").length;
  if (done === plan.length) return { done, total: plan.length, lines: [], more: 0, allDone: true };

  const remaining: TodoLine[] = plan.filter((step) => step.status !== "done").map((step) => ({
    kind: step.status === "in_progress" ? "active" : "pending",
    text: stripControls(step.text),
  }));
  const first: TodoLine[] = done ? [{ kind: "done", count: done }] : [];
  const limit = Math.max(1, Math.floor(maxLines));
  const shown = remaining.slice(0, Math.max(0, limit - first.length));
  return {
    done,
    total: plan.length,
    lines: [...first, ...shown],
    more: remaining.length - shown.length,
    allDone: false,
  };
}

export function todoText(fold: TodoFold): string[] {
  if (fold.allDone) return [`✓ TODO ${fold.done}/${fold.total}`];
  const lines = fold.lines.map((line) => {
    if (line.kind === "done") return `✓ ${line.count} done`;
    return `${line.kind === "active" ? "■" : "□"} ${line.text}`;
  });
  if (fold.more) lines[lines.length - 1] += ` (+${fold.more})`;
  return [`TODO · ${fold.done}/${fold.total}`, ...lines.map((line, i) => `${i === lines.length - 1 ? "└─" : "├─"} ${line}`)];
}

function cut(text: string, width: number): string {
  if (text.length <= width) return text;
  return width < 1 ? "" : `${text.slice(0, width - 1)}…`;
}

export function goalLine(goal: GoalView | undefined, width: number): string | undefined {
  if (!goal) return undefined;
  const round = `${goal.round}/${goal.maxRounds === 0 ? "∞" : goal.maxRounds}`;
  const prefix = `🎯 ${round}${goal.status === "active" ? "" : ` (${goal.status})`}`;
  const text = goal.text ? stripControls(goal.text) : "";
  return cut(`${prefix}${text ? ` · ${text}` : ""}`, width);
}
