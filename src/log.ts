export type Level = "debug" | "info" | "warn" | "error";

/** What the modules log through; narrow on purpose, so a test stub need not implement the sink. */
export interface Logger {
  debug(m: string, ctx?: string): void;
  info(m: string, ctx?: string): void;
  warn(m: string, ctx?: string): void;
  error(m: string, ctx?: string): void;
  setLevel(l: Level): void;
}

const order: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
let current: Level = "info";
/** Where a line goes. `rho tui` redirects it, because its screen owns stdout. */
let sink: ((level: Level, line: string) => void) | undefined;

function emit(level: Level, m: string, ctx?: string): void {
  if (order[level] < order[current]) return;
  const line = `${new Date().toISOString()} ${level.toUpperCase()}${ctx ? ` [${ctx}]` : ""} ${m}`;
  if (sink) return sink(level, line);
  (level === "warn" || level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
}

export const log: Logger & { setSink(fn: ((level: Level, line: string) => void) | undefined): void } = {
  debug: (m, ctx) => emit("debug", m, ctx),
  info: (m, ctx) => emit("info", m, ctx),
  warn: (m, ctx) => emit("warn", m, ctx),
  error: (m, ctx) => emit("error", m, ctx),
  setLevel(l: Level): void { current = l; },
  /** Sends every line to `fn` instead of stdout/stderr; `undefined` restores the default. */
  setSink(fn): void { sink = fn; },
};
