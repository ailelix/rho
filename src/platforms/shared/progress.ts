import type { StatusView } from "../../gateway/platform.ts";
import { foldPlan, goalLine, todoText } from "../../utils/todo-view.ts";

export interface ProgressHandle {
  edit(text: string): Promise<void>;
  delete(): Promise<void>;
}

export const EDIT_INTERVAL_MS = 3000;
export const MAX_DETAIL_LINES = 15;
export const DEFAULT_MAX_CHARS = 2000;
/** Messaging platforms cannot be asked their width, so each progress or detail line is cut to this many characters by default. */
export const DEFAULT_LINE_CHARS = 120;

/** The run's plan and goal, in the same text form as the TUI block. */
export function headerFor(view: StatusView): string[] {
  const fold = foldPlan(view.plan);
  const lines = fold ? todoText(fold) : [];
  const goal = goalLine(view.goal, DEFAULT_LINE_CHARS);
  if (goal !== undefined) lines.push(goal);
  return lines;
}

export interface ProgressOptions {
  now?: () => number;
  maxChars?: number;
  lineChars?: number;
  editIntervalMs?: number;
}

function clipLine(line: string, lineChars: number): string {
  const chars = [...line];
  return chars.length > lineChars ? chars.slice(0, lineChars - 1).join("") + "…" : line;
}

/**
 * One progress message per run: sent once, then edited at most once per `editIntervalMs`. The last line a
 * throttled edit skipped is shown when the message is finished, so a closing line (`↪ Detached (<id>).`) is never lost.
 * In detailed mode, succeeded tool calls accumulate in the same message (last 15 lines, with `… N earlier` above).
 */
export class ProgressMessage {
  private handle: ProgressHandle | null = null;
  /** True from the first update/detail until finish, including while the first send is unresolved. */
  private started = false;
  private lastAt = 0;
  private unsent = false;
  private sentText: string | undefined;
  private statusText: string | undefined;
  private headerLines: string[] = [];
  private readonly details: string[] = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly maxChars: number;
  private readonly lineChars: number;
  private readonly editIntervalMs: number;

  constructor(
    private readonly send: (text: string) => Promise<ProgressHandle>,
    options: ProgressOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
    this.lineChars = options.lineChars ?? DEFAULT_LINE_CHARS;
    this.editIntervalMs = options.editIntervalMs ?? EDIT_INTERVAL_MS;
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => {});
    return next;
  }

  private render(): string {
    const tailCount = Math.min(this.details.length, MAX_DETAIL_LINES);
    const build = (keep: number): string => {
      const hidden = this.details.length - keep;
      const slice = keep > 0 ? this.details.slice(-keep) : [];
      const details = keep > 0 && hidden > 0 ? [`… ${hidden} earlier`, ...slice] : [...slice];
      const lines = [...this.headerLines, ...details];
      if (this.statusText !== undefined) lines.push(this.statusText);
      return lines.join("\n");
    };
    let keep = tailCount;
    let text = build(keep);
    while (text.length > this.maxChars && keep > 0) {
      keep--;
      text = build(keep);
    }
    if (text.length <= this.maxChars) return text;
    if (this.statusText !== undefined) {
      const status = this.statusText.length > this.maxChars ? this.statusText.slice(0, this.maxChars - 1) + "…" : this.statusText;
      const room = this.maxChars - status.length - 1;
      const header = this.headerLines.join("\n");
      if (room <= 0 || !header) return status;
      const head = header.length > room ? header.slice(0, room - 1) + "…" : header;
      return `${head}\n${status}`;
    }
    return text.slice(0, this.maxChars - 1) + "…";
  }

  private async flushNow(): Promise<void> {
    // A header arriving after finish belongs to the next run and must not create a message on its own.
    if (!this.started && !this.handle) return;
    const t = this.now();
    const text = this.render();
    if (!text) return;
    if (!this.handle) {
      this.handle = await this.send(text);
      this.lastAt = t;
      this.sentText = text;
      this.unsent = false;
    } else if (text === this.sentText) {
      this.unsent = false;
    } else if (t - this.lastAt >= this.editIntervalMs) {
      this.unsent = true;
      await this.handle.edit(text);
      this.lastAt = t;
      this.sentText = text;
      this.unsent = false;
    } else {
      this.unsent = true;
    }
  }

  update(line: string): Promise<void> {
    this.started = true;
    this.statusText = clipLine(line, this.lineChars);
    return this.enqueue(() => this.flushNow());
  }

  detail(line: string): Promise<void> {
    this.started = true;
    this.details.push(clipLine(line, this.lineChars));
    return this.enqueue(() => this.flushNow());
  }

  /** Update the plan/goal header without creating a progress message outside a run. */
  header(lines: string[]): Promise<void> {
    const next = lines.map((line) => clipLine(line, this.lineChars));
    if (next.length === this.headerLines.length && next.every((line, i) => line === this.headerLines[i])) return Promise.resolve();
    this.headerLines = next;
    return this.handle || this.started ? this.enqueue(() => this.flushNow()) : Promise.resolve();
  }

  finish(ok: boolean, cleanup: boolean): Promise<void> {
    return this.enqueue(async () => {
      const h = this.handle;
      this.started = false;
      const dirty = this.unsent;
      const prevSent = this.sentText;
      const finalText = this.render();
      this.handle = null;
      this.lastAt = 0;
      this.unsent = false;
      this.sentText = undefined;
      this.statusText = undefined;
      this.headerLines = [];
      this.details.length = 0;
      if (!h) return;
      if (ok && cleanup) await h.delete();
      else if (dirty && finalText && finalText !== prevSent) await h.edit(finalText);
    });
  }
}

/** Status shared within a channel/thread without transferring ownership of any sink's progress handle. */
export class ProgressHub {
  private readonly active = new Set<ProgressMessage>();
  private latest: string[] = [];

  /** Register a sink's first progress activity and seed its header before its first send. */
  start(progress: ProgressMessage): void {
    this.active.add(progress);
    void progress.header(this.latest);
  }

  /** Apply a status header to active run messages, or store it for the next run without sending one. */
  header(lines: string[]): void {
    this.latest = [...lines];
    for (const progress of this.active) void progress.header(lines);
  }

  /** Finish only this sink's message; unrelated active sinks keep their own handles. */
  finish(progress: ProgressMessage): void {
    this.active.delete(progress);
  }
}
