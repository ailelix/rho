export interface ProgressHandle { edit(text: string): Promise<void>; delete(): Promise<void> }

export const EDIT_INTERVAL_MS = 3000;

/** One progress message per run: sent once, then edited at most once per EDIT_INTERVAL_MS. */
export class ProgressMessage {
  private handle: ProgressHandle | null = null;
  private lastAt = 0;

  constructor(
    private readonly send: (text: string) => Promise<ProgressHandle>,
    private readonly now: () => number = Date.now,
  ) {}

  async update(line: string): Promise<void> {
    const t = this.now();
    if (!this.handle) {
      this.handle = await this.send(line);
      this.lastAt = t;
    } else if (t - this.lastAt >= EDIT_INTERVAL_MS) {
      this.lastAt = t;
      await this.handle.edit(line);
    }
  }

  async finish(ok: boolean, cleanup: boolean): Promise<void> {
    const h = this.handle;
    this.handle = null;
    if (h && ok && cleanup) await h.delete();
  }
}
