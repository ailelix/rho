const MAX_PREVIEW = 80;
const MAIN_KEYS = ["command", "url", "path", "query", "text"] as const;

function mainArg(args: unknown): string {
  if (typeof args === "string") return args;
  if (args && typeof args === "object") {
    const o = args as Record<string, unknown>;
    for (const k of MAIN_KEYS) if (typeof o[k] === "string") return o[k] as string;
  }
  return JSON.stringify(args) ?? "";
}

const MAX_STEP = 40;

/** One line, control characters stripped, so a step cannot break the progress line's shape. */
function stepText(step: string): string {
  const one = step.replace(/\r?\n/g, " ").replace(/[\u0000-\u001f\u007f]/g, "");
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
  let preview = mainArg(args).replace(/\r?\n/g, " ");
  if (preview.length > MAX_PREVIEW) preview = preview.slice(0, MAX_PREVIEW - 1) + "…";
  const head = plan ? `${plan.at}/${plan.of} ${stepText(plan.step)} · ` : "";
  return `${head}${turn}/${maxTurns === 0 ? "∞" : maxTurns}: ${tool} ${preview}`;
}
