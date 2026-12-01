import type { HistoryEntry } from "./history.ts";
import type { ApprovalHandle, ApprovalView } from "../approval/view.ts";
import type { Outgoing, StatusView } from "./platform";

export type SinkMode =
  | { kind: "attached"; out: Outgoing }
  | { kind: "detached"; out: Outgoing };

/**
 * The one stable Outgoing a session owns. The Router points it at a place's channel; attached it forwards
 * everything, detached it sends only headed replies and labelled approvals, and unpointed it does nothing.
 */
export class SessionSink implements Outgoing {
  private current: SinkMode | undefined;

  /** Read at each use: the short and the title can change after the sink is made. */
  constructor(
    private readonly label: () => { short: string; title: string },
    /**
     * A following sink (a subagent's) reads its leader's mode at each use and ignores point(). Only its approvals
     * are forwarded, labelled with its own session; everything else is the leader's to show.
     */
    private readonly follow?: () => SinkMode | undefined,
  ) {}

  point(mode: SinkMode): void { if (!this.follow) this.current = mode; }
  get mode(): SinkMode | undefined { return this.follow ? this.follow() : this.current; }
  /** An Outgoing that writes to mode.out exactly as this sink would in that mode; the sink's own mode is unchanged. */
  through(mode: SinkMode): Outgoing {
    const s = new SessionSink(this.label);
    s.point(mode);
    return s;
  }

  async reply(text: string): Promise<void> {
    const m = this.follow ? undefined : this.current;
    if (!m) return;
    if (m.kind === "attached") return m.out.reply(text);
    const { short, title } = this.label();
    return m.out.reply(`**${title}** (${short})\n\n${text}`);
  }
  async notice(text: string): Promise<void> {
    const m = this.follow ? undefined : this.current;
    if (m?.kind === "attached" && m.out.notice) return m.out.notice(text);
    return this.reply(text);
  }
  async typing(): Promise<void> {
    if (!this.follow && this.current?.kind === "attached") return this.current.out.typing();
  }
  async progress(line: string): Promise<void> {
    if (!this.follow && this.current?.kind === "attached") return this.current.out.progress(line);
  }
  async detail(line: string): Promise<void> {
    if (!this.follow && this.current?.kind === "attached") return this.current.out.detail?.(line);
  }
  async finishProgress(ok: boolean): Promise<void> {
    if (!this.follow && this.current?.kind === "attached") return this.current.out.finishProgress(ok);
  }
  async ack(kind: "steered" | "queued"): Promise<void> {
    if (!this.follow && this.current?.kind === "attached") return this.current.out.ack(kind);
  }
  async attach(path: string, caption?: string): Promise<void> {
    if (!this.follow) return this.current?.out.attach(path, caption);
  }
  async approval(view: ApprovalView): Promise<ApprovalHandle> {
    const m = this.mode;
    if (!m) throw new Error("nobody is present to give it");
    return m.out.approval({ ...view, session: this.label(), attached: m.kind === "attached" });
  }
  /** A secret goes wherever the session's prompts go; a platform that cannot ask resolves undefined. */
  async secret(name: string, signal?: AbortSignal): Promise<string | undefined> {
    const m = this.mode;
    if (!m) return undefined;
    return m.out.secret?.(name, signal);
  }
  canAskSecret(): boolean {
    const m = this.mode;
    if (!m) return false;
    return m.out.canAskSecret ? m.out.canAskSecret() : Boolean(m.out.secret);
  }
  status(view: StatusView): void {
    if (!this.follow && this.current?.kind === "attached") this.current.out.status?.(view);
  }
  history(entries: HistoryEntry[]): void {
    if (!this.follow && this.current?.kind === "attached") this.current.out.history?.(entries);
  }
}
