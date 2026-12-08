/** Shared tool-line formatting: emojis, control stripping and argument previews for progress/detail lines. */
const MAX_PREVIEW = 500;
const MAIN_KEYS = ["command", "url", "path", "query", "text", "source", "request"] as const;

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

/** Single line, with line breaks collapsed to spaces and C0/C1/DEL/Unicode separator/bidi controls stripped. */
export function stripControls(s: string): string {
  return s
    .replace(/\r\n?|\n/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "");
}

/** Single-line control-safe argument preview capped at `max` chars. */
export function argPreview(args: unknown, max = MAX_PREVIEW): string {
  const one = stripControls(mainArg(args));
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
}

/** One emoji per tool, so a progress line says at a glance what kind of work it is. */
const TOOL_EMOJI: Record<string, string> = {
  read: "📖", ls: "📂", find: "🔍", grep: "🔍", bash: "💻", write: "✏️", edit: "✏️",
  web_search: "🔎", web_fetch: "🌐", stage: "📦", install: "📦", subagent: "🤖", update_plan: "📋",
  tool_search: "🧰", send_file: "📎", speak: "🔊", transcribe: "🎧", skill_list: "🧩", mcp_list: "🔌", mcp: "🔌",
};

export function toolEmoji(tool: string): string {
  const known = TOOL_EMOJI[tool];
  if (known) return known;
  if (tool.startsWith("memory_")) return "🧠";
  if (tool.startsWith("cron_")) return "⏰";
  if (tool.startsWith("mcp__") || tool.startsWith("mcp_")) return "🔌";
  return "🔧";
}
