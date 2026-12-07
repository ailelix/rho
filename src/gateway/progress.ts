import { argPreview, stripControls, toolEmoji } from "../utils/tool-format.ts";

export { argPreview, toolEmoji } from "../utils/tool-format.ts";

const MAX_STEP = 40;

/** One line, control characters stripped, so a step cannot break the progress line's shape. */
function stepText(step: string): string {
  const one = stripControls(step);
  return one.length > MAX_STEP ? one.slice(0, MAX_STEP - 1) + "…" : one;
}

export interface PlanInLine {
  /** The in-progress step's 1-based position among the steps. */
  at: number;
  /** How many steps there are. */
  of: number;
  /** The in-progress step's text. */
  step: string;
}

export function progressLine(turn: number, maxTurns: number, tool: string, args: unknown, plan?: PlanInLine): string {
  const head = plan ? `${plan.at}/${plan.of} ${stepText(plan.step)} · ` : "";
  return `${head}${turn}/${maxTurns === 0 ? "∞" : maxTurns}: ${toolEmoji(tool)} ${stripControls(tool)} ${argPreview(args)}`;
}

/** One succeeded-tool line for `[runs] progress = "detailed"`; subagent calls are prefixed with `<short> `. */
export function detailLine(tool: string, args: unknown, subagentShort?: string): string {
  const prefix = subagentShort ? `${stripControls(subagentShort)} ` : "";
  return `${prefix}${toolEmoji(tool)} ${stripControls(tool)}: ${argPreview(args)}`;
}

/** The detailed-progress line naming the memory notes recalled into the owner's message. */
export function recallDetailLine(slugs: readonly string[]): string {
  return `🧠 recall: ${slugs.map(stripControls).join(", ")}`;
}
