import type { StatusView } from "../../gateway/platform.ts";
import { foldPlan, goalLine, todoText } from "../../utils/todo-view.ts";
import { plainCut, type StatusStyle } from "./status-line.ts";

/** The plan and goal immediately above the editor; an all-done plan leaves no standing card. */
export function todoBlockLines(view: StatusView | undefined, width: number, style: StatusStyle): string[] {
  const fold = foldPlan(view?.plan);
  const lines = fold && !fold.allDone ? todoText(fold) : [];
  const goal = goalLine(view?.goal, width);
  if (goal !== undefined) lines.push(goal);
  return lines.map((line) => style.dim(plainCut(line, width)));
}
