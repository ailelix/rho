type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
let current: Level = "info";

function emit(level: Level, m: string, ctx?: string): void {
  if (order[level] < order[current]) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()}${ctx ? ` [${ctx}]` : ""} ${m}\n`;
  (level === "warn" || level === "error" ? process.stderr : process.stdout).write(line);
}

export const log = {
  debug: (m: string, ctx?: string) => emit("debug", m, ctx),
  info: (m: string, ctx?: string) => emit("info", m, ctx),
  warn: (m: string, ctx?: string) => emit("warn", m, ctx),
  error: (m: string, ctx?: string) => emit("error", m, ctx),
  setLevel(l: Level): void { current = l; },
};
