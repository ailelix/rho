import { isKeyRelease, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ApprovalChoice, ApprovalView } from "../../gateway/platform.ts";
import { plainCut } from "./status-line.ts";

/** Enter is ignored this long after a prompt becomes the shown one, so a key already in flight cannot answer it. */
export const ARM_MS = 500;
/** The most detail lines shown; a longer command is cut so the status line and editor stay on screen. */
export const DETAIL_LINES = 6;

export type PopupKey = "left" | "right" | "enter" | "tab" | "escape" | "other";

const KEYS: [PopupKey, string][] = [
  ["left", "left"],
  ["right", "right"],
  ["enter", "enter"],
  ["tab", "tab"],
  ["escape", "escape"],
];

/**
 * Exactly one key press of these, else "other". A bracketed paste arrives as one string and is never a key,
 * so pasted text (even with a newline in it) can never answer a prompt; a key release is not a press.
 */
export function classifyKey(data: string): PopupKey {
  if (data.startsWith("\x1b[200~") || isKeyRelease(data)) return "other";
  for (const [k, id] of KEYS) if (matchesKey(data, id as Parameters<typeof matchesKey>[1])) return k;
  return "other";
}

export type PopupAction =
  | { kind: "answer"; id: string; choice: ApprovalChoice }
  | { kind: "consume" } // the popup took the key; the editor must not see it
  | { kind: "pass" }; // the editor gets the key

const ORDER: ApprovalChoice[] = ["once", "session", "always", "deny"];
const LABEL: Record<ApprovalChoice, string> = {
  once: "Allow once",
  session: "Allow for session",
  always: "Always allow",
  deny: "Deny",
};

/** The queue of waiting prompts and the keys that answer the shown one. Pure: the clock is injected. */
export class PopupModel {
  private queue: ApprovalView[] = [];
  private shownAt = 0;
  private cursor: ApprovalChoice | undefined;
  private tabbedIn = false;
  private inFlight = false;

  constructor(private readonly now: () => number) {}

  add(view: ApprovalView): void {
    if (this.queue.some((v) => v.id === view.id)) return;
    this.queue.push(view);
    if (this.queue.length === 1) this.show();
  }

  /** Removes a prompt. Only the shown one's removal changes what is on screen. */
  settle(id: string): void {
    const i = this.queue.findIndex((v) => v.id === id);
    if (i < 0) return;
    this.queue.splice(i, 1);
    if (i === 0) this.show();
  }

  private show(): void {
    this.shownAt = this.now();
    this.inFlight = false;
    const cs = this.choices();
    this.cursor = cs.includes("once") ? "once" : cs[0];
  }

  private choices(): ApprovalChoice[] {
    const offered = this.queue[0]?.choices ?? [];
    return ORDER.filter((c) => offered.includes(c));
  }

  get shown(): ApprovalView | undefined {
    return this.queue[0];
  }
  get count(): number {
    return this.queue.length;
  }
  get selected(): ApprovalChoice | undefined {
    return this.shown ? this.cursor : undefined;
  }
  get answering(): boolean {
    return this.inFlight;
  }

  /** Whether ←/→/Enter are the popup's: a prompt is shown and (the editor is empty or Tab moved in). */
  live(editorEmpty: boolean): boolean {
    return this.shown !== undefined && (editorEmpty || this.tabbedIn);
  }

  key(k: PopupKey, ctx: { editorEmpty: boolean; menuOpen: boolean }): PopupAction {
    const shown = this.shown;
    if (!shown) return PASS;
    if (!this.live(ctx.editorEmpty)) {
      // Tab is the way in while a draft is being written, unless an autocomplete menu owns it.
      if (k === "tab" && !ctx.menuOpen) {
        this.tabbedIn = true;
        return CONSUME;
      }
      return PASS;
    }
    switch (k) {
      case "left":
      case "right": {
        const cs = this.choices();
        const at = this.cursor ? cs.indexOf(this.cursor) : 0;
        this.cursor = cs[Math.min(cs.length - 1, Math.max(0, at + (k === "right" ? 1 : -1)))];
        return CONSUME;
      }
      case "enter": {
        if (this.now() - this.shownAt < ARM_MS || this.inFlight || !this.cursor) return CONSUME;
        this.inFlight = true;
        return { kind: "answer", id: shown.id, choice: this.cursor };
      }
      case "escape":
        if (!this.tabbedIn) return PASS;
        this.tabbedIn = false;
        return CONSUME;
      case "tab":
        return CONSUME;
      default:
        this.tabbedIn = false;
        return PASS;
    }
  }
}

const PASS: PopupAction = { kind: "pass" };
const CONSUME: PopupAction = { kind: "consume" };

export interface PopupStyle {
  border(s: string): string;
  title(s: string): string;
  dim(s: string): string;
  selected(s: string): string;
}
const PLAIN: PopupStyle = { border: (s) => s, title: (s) => s, dim: (s) => s, selected: (s) => s };

const pad = (s: string, w: number) => s + " ".repeat(Math.max(0, w - visibleWidth(s)));

/** `╭─ <text> ───── <right> ─╮`, exactly `width` columns; `text` is cut to leave a dash of fill. */
function edge(l: string, r: string, text: string, right: string, width: number, style: PopupStyle, paint: (s: string) => string): string {
  const rw = right ? visibleWidth(right) + 2 : 0;
  const t = plainCut(text, Math.max(1, width - 7 - rw));
  const fill = Math.max(0, width - 6 - visibleWidth(t) - rw);
  return (
    style.border(`${l}─ `) +
    paint(t) +
    style.border(` ${"─".repeat(fill)}${right ? ` ${right} ` : ""}─${r}`)
  );
}

/** The bordered box, every line exactly `width` columns. Empty when nothing is shown. */
export function popupLines(m: PopupModel, width: number, editorEmpty: boolean, style: PopupStyle = PLAIN): string[] {
  const v = m.shown;
  if (!v || width < 12) return [];
  const inner = width - 4;
  const row = (content: string) => `${style.border("│ ")}${pad(content, inner)}${style.border(" │")}`;

  const who = v.session ? ` · ${v.session.short}:${v.session.title}` : "";
  const title = edge("╭", "╮", `🔐 ${v.tool}${who}`, m.count > 1 ? `1/${m.count}` : "", width, style, style.title);

  let detail = wrapTextWithAnsi(v.detail, inner);
  if (detail.length > DETAIL_LINES) {
    detail = detail.slice(0, DETAIL_LINES);
    // Reserve a column so the ellipsis always fits, even on a full-width line.
    detail[DETAIL_LINES - 1] = `${plainCut(detail[DETAIL_LINES - 1] ?? "", inner - 1).replace(/…$/, "")}…`;
  }
  const lines = detail.map((l) => row(l));
  if (v.reasons.length) lines.push(row(style.dim(plainCut(`why: ${v.reasons.join("; ")}`, inner))));

  const cs = ORDER.filter((c) => v.choices.includes(c));
  const buttons = cs.map((c) => (c === m.selected ? style.selected(`[ ${LABEL[c]} ]`) : `  ${LABEL[c]}  `)).join("");
  lines.push(row(visibleWidth(buttons) > inner ? plainCut(buttons.replace(/\x1b\[[0-9;]*m/g, ""), inner) : buttons));

  const footer = m.answering ? "answering…" : m.live(editorEmpty) ? "←/→ select · Enter answer" : "Tab to answer";
  return [title, ...lines, edge("╰", "╯", footer, "", width, style, style.dim)];
}
