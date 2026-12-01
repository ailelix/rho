export interface ProgressHandle {
  edit(text: string): Promise<void>;
  delete(): Promise<void>;
}

export const EDIT_INTERVAL_MS = 3000;
export const MAX_DETAIL_LINES = 15;
export const DEFAULT_MAX_CHARS = 2000;
/** Messaging platforms cannot be asked their width, so each progress or detail line is cut to this many characters by default. */
export const DEFAULT_LINE_CHARS = 120;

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
  private lastAt = 0;
  private unsent = false;
  private sentText: string | undefined;
  private statusText: string | undefined;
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
      const lines = hidden > 0 ? [`… ${hidden} earlier`, ...slice] : [...slice];
      if (this.statusText !== undefined) lines.push(this.statusText);
      return lines.join("\n");
    };
    let keep = tailCount;
    let text = build(keep);
    while (text.length > this.maxChars && keep > 0) {
      keep--;
      text = build(keep);
    }
    return text.length > this.maxChars ? text.slice(0, this.maxChars - 1) + "…" : text;
  }

  private async flushNow(): Promise<void> {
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
    this.statusText = clipLine(line, this.lineChars);
    return this.enqueue(() => this.flushNow());
  }

  detail(line: string): Promise<void> {
    this.details.push(clipLine(line, this.lineChars));
    return this.enqueue(() => this.flushNow());
  }

  finish(ok: boolean, cleanup: boolean): Promise<void> {
    return this.enqueue(async () => {
      const h = this.handle;
      const dirty = this.unsent;
      const prevSent = this.sentText;
      const finalText = this.render();
      this.handle = null;
      this.lastAt = 0;
      this.unsent = false;
      this.sentText = undefined;
      this.statusText = undefined;
      this.details.length = 0;
      if (!h) return;
      if (ok && cleanup) await h.delete();
      else if (dirty && finalText && finalText !== prevSent) await h.edit(finalText);
    });
  }
}
