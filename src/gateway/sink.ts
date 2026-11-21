import type { ApprovalHandle, ApprovalView, Outgoing } from "./platform";

export type SinkMode =
  | { kind: "attached"; out: Outgoing }
  | { kind: "detached"; out: Outgoing; short: () => string; title: () => string };

/**
 * The one stable Outgoing a session owns. The Router points it at a place's channel; attached it forwards
 * everything, detached it sends only headed replies and labelled approvals, and unpointed it does nothing.
 */
export class SessionSink implements Outgoing {
  private current: SinkMode | undefined;

  point(mode: SinkMode): void { this.current = mode; }
  get mode(): SinkMode | undefined { return this.current; }

  async reply(text: string): Promise<void> {
    const m = this.current;
    if (!m) return;
    if (m.kind === "attached") return m.out.reply(text);
    return m.out.reply(`**${m.title()}** (${m.short()})\n\n${text}`);
  }
  async typing(): Promise<void> {
    if (this.current?.kind === "attached") return this.current.out.typing();
  }
  async progress(line: string): Promise<void> {
    if (this.current?.kind === "attached") return this.current.out.progress(line);
  }
  async finishProgress(ok: boolean): Promise<void> {
    if (this.current?.kind === "attached") return this.current.out.finishProgress(ok);
  }
  async ack(kind: "steered" | "queued"): Promise<void> {
    if (this.current?.kind === "attached") return this.current.out.ack(kind);
  }
  async attach(path: string, caption?: string): Promise<void> {
    return this.current?.out.attach(path, caption);
  }
  sessionTitle(title: string): void {
    if (this.current?.kind === "attached") this.current.out.sessionTitle?.(title);
  }
  async approval(view: ApprovalView): Promise<ApprovalHandle> {
    const m = this.current;
    if (!m) throw new Error("nobody is present to give it");
    if (m.kind === "attached") return m.out.approval(view);
    return m.out.approval({ ...view, session: { short: m.short(), title: m.title() } });
  }
}
