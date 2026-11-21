export interface ProgressHandle { edit(text: string): Promise<void>; delete(): Promise<void> }

export const EDIT_INTERVAL_MS = 3000;

/**
 * One progress message per run: sent once, then edited at most once per EDIT_INTERVAL_MS. The last line a
 * throttled edit skipped is shown when the message is finished, so a closing line (`↪ Detached (<id>).`) is never lost.
 */
export class ProgressMessage {
  private handle: ProgressHandle | null = null;
  private lastAt = 0;
  private unsent: string | undefined;

  constructor(
    private readonly send: (text: string) => Promise<ProgressHandle>,
    private readonly now: () => number = Date.now,
  ) {}

  async update(line: string): Promise<void> {
    const t = this.now();
    if (!this.handle) {
      this.handle = await this.send(line);
      this.lastAt = t;
      this.unsent = undefined;
    } else if (t - this.lastAt >= EDIT_INTERVAL_MS) {
      this.lastAt = t;
      this.unsent = undefined;
      await this.handle.edit(line);
    } else {
      this.unsent = line;
    }
  }

  async finish(ok: boolean, cleanup: boolean): Promise<void> {
    const h = this.handle;
    const last = this.unsent;
    this.handle = null;
    this.unsent = undefined;
    if (!h) return;
    if (ok && cleanup) await h.delete();
    else if (last !== undefined) await h.edit(last);
  }
}
