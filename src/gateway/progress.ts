/**
 * A safety cap only: the TUI and the web cut a line to their own width, and Discord to DISCORD_LINE_CHARS, so the
 * argument is not cut here to suit any one of them.
 */
const MAX_PREVIEW = 500;
const MAIN_KEYS = ["command", "url", "path", "query", "text", "source", "request"] as const;

/**
 * The argument a line shows: a known main key, else the only string argument, else the JSON. A bare value also
 * keeps JSON's closing `"}` out of a URL that Discord links.
 */
function mainArg(args: unknown): string {
  if (typeof args === "string") return args;
  if (args && typeof args === "object") {
    const o = args as Record<string, unknown>;
    for (const k of MAIN_KEYS) if (typeof o[k] === "string") return o[k] as string;
    const strings = Object.values(o).filter((v): v is string => typeof v === "string");
    if (strings.length === 1) return strings[0]!;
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

/**
 * Single-line control-safe argument preview capped at `max` chars (MAX_PREVIEW for progress lines; a message that
 * quotes an argument, such as /install's start text, passes a shorter one).
 */
export function argPreview(args: unknown, max = MAX_PREVIEW): string {
  const one = stripControls(mainArg(args));
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** One emoji per tool, so a progress line says at a glance what kind of work it is. */
const TOOL_EMOJI: Record<string, string> = {
  read: "📖", ls: "📂", find: "🔍", grep: "🔍", bash: "💻", write: "✏️", edit: "✏️",
  web_search: "🔎", web_fetch: "🌐", stage: "📦", install: "📦", subagent: "🤖", update_plan: "📋",
  tool_search: "🧰", send_file: "📎", skill_list: "🧩", mcp_list: "🔌", mcp: "🔌",
};

export function toolEmoji(tool: string): string {
  const known = TOOL_EMOJI[tool];
  if (known) return known;
  if (tool.startsWith("memory_")) return "🧠";
  if (tool.startsWith("cron_")) return "⏰";
  if (tool.startsWith("mcp__") || tool.startsWith("mcp_")) return "🔌";
  return "🔧";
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
