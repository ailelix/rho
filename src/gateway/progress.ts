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

/** Single line, with line breaks collapsed to spaces and C0/C1/DEL/Unicode separator/bidi controls stripped. */
function stripControls(s: string): string {
  return s
    .replace(/\r\n?|\n/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
}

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

/** Single-line control-safe argument preview capped at 80 chars, shared by default and detailed progress lines. */
export function argPreview(args: unknown): string {
  const one = stripControls(mainArg(args));
  return one.length > MAX_PREVIEW ? one.slice(0, MAX_PREVIEW - 1) + "…" : one;
}

export function progressLine(turn: number, maxTurns: number, tool: string, args: unknown, plan?: PlanInLine): string {
  const head = plan ? `${plan.at}/${plan.of} ${stepText(plan.step)} · ` : "";
  return `${head}${turn}/${maxTurns === 0 ? "∞" : maxTurns}: ${stripControls(tool)} ${argPreview(args)}`;
}

/** One succeeded-tool line for `[runs] progress = "detailed"`; subagent calls are prefixed with `<short> `. */
export function detailLine(tool: string, args: unknown, subagentShort?: string): string {
  const prefix = subagentShort ? `${stripControls(subagentShort)} ` : "";
  return `${prefix}✓ ${stripControls(tool)}: ${argPreview(args)}`;
}
