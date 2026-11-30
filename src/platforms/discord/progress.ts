export interface ProgressHandle { edit(text: string): Promise<void>; delete(): Promise<void> }

export const EDIT_INTERVAL_MS = 3000;
export const MAX_DETAIL_LINES = 15;
const DISCORD_MAX_CHARS = 2000;
/** Discord cannot be asked its width, so each progress or detail line is cut to this many characters. */
export const DISCORD_LINE_CHARS = 120;

function clipLine(line: string): string {
  const chars = [...line];
  return chars.length > DISCORD_LINE_CHARS ? chars.slice(0, DISCORD_LINE_CHARS - 1).join("") + "…" : line;
}

/**
 * One progress message per run: sent once, then edited at most once per EDIT_INTERVAL_MS. The last line a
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

  constructor(
    private readonly send: (text: string) => Promise<ProgressHandle>,
    private readonly now: () => number = Date.now,
  ) {}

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
    while (text.length > DISCORD_MAX_CHARS && keep > 0) {
      keep--;
      text = build(keep);
    }
    return text.length > DISCORD_MAX_CHARS ? text.slice(0, DISCORD_MAX_CHARS - 1) + "…" : text;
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
    } else if (t - this.lastAt >= EDIT_INTERVAL_MS) {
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
    this.statusText = clipLine(line);
    return this.enqueue(() => this.flushNow());
  }

  detail(line: string): Promise<void> {
    this.details.push(clipLine(line));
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
