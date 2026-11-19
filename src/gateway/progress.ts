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

export function progressLine(turn: number, maxTurns: number, tool: string, args: unknown): string {
  let preview = mainArg(args).replace(/\r?\n/g, " ");
  if (preview.length > MAX_PREVIEW) preview = preview.slice(0, MAX_PREVIEW - 1) + "…";
  return `${turn}/${maxTurns === 0 ? "∞" : maxTurns}: ${tool} ${preview}`;
}
