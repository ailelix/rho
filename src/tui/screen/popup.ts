import { isKeyRelease, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ApprovalChoice, ApprovalView } from "../../gateway/platform.ts";
import { plainCut } from "./status-line.ts";

/** Enter is ignored this long after a prompt becomes the shown one, so a key already in flight cannot answer it. */
export const ARM_MS = 500;
/** The most detail lines shown; a longer command is cut so the status line and editor stay on screen. */
export const DETAIL_LINES = 6;

/** "none" is a key release: it changes nothing, so a release can never end Tab-moved-in or answer anything. */
export type PopupKey = "left" | "right" | "enter" | "tab" | "escape" | "other" | "none";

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
  if (isKeyRelease(data)) return "none";
  // Ctrl+J is the editor's newline key; in legacy mode matchesKey would call it Enter.
  if (data.startsWith("\x1b[200~") || data === "\n") return "other";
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
    // Tab-moved-in belongs to the prompt it was pressed for, never to a later one.
    this.tabbedIn = false;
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
    if (!shown || k === "none") return PASS;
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

/**
 * Makes control characters visible: a call is model-written text and must not carry terminal escapes
 * (an SGR "conceal" would hide part of the command from the prompt) or tabs that shift the border.
 * `\n` survives only when `keepNewline`.
 */
export function visible(s: string, keepNewline = false): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === "\n") out += keepNewline ? "\n" : "↵";
    else if (ch === "\t") out += "    ";
    else if (c < 0x20) out += String.fromCodePoint(0x2400 + c);
    else if (c === 0x7f) out += "␡";
    else if (c >= 0x80 && c <= 0x9f) out += "�";
    else out += ch;
  }
  return out;
}

/** The buttons in `inner` columns with the selection always whole and styled: tighten gaps, then show a window. */
function buttonsLine(cs: ApprovalChoice[], sel: ApprovalChoice | undefined, inner: number, style: PopupStyle): string {
  const w = (c: ApprovalChoice, padding: number) => LABEL[c].length + (c === sel ? 4 : 2 * padding);
  const draw = (c: ApprovalChoice, padding: number) =>
    c === sel ? style.selected(`[ ${LABEL[c]} ]`) : `${" ".repeat(padding)}${LABEL[c]}${" ".repeat(padding)}`;
  for (const padding of [2, 1]) {
    if (cs.reduce((n, c) => n + w(c, padding), 0) <= inner) return cs.map((c) => draw(c, padding)).join("");
  }
  const at = Math.max(0, sel ? cs.indexOf(sel) : 0);
  let lo = at;
  let hi = at;
  const total = (a: number, b: number) =>
    cs.slice(a, b + 1).reduce((n, c) => n + w(c, 1), 0) + (a > 0 ? 1 : 0) + (b < cs.length - 1 ? 1 : 0);
  for (;;) {
    if (hi + 1 < cs.length && total(lo, hi + 1) <= inner) hi++;
    else if (lo > 0 && total(lo - 1, hi) <= inner) lo--;
    else break;
  }
  const only = cs[at];
  if (only && lo === hi && total(lo, hi) > inner) return style.selected(plainCut(`[ ${LABEL[only]} ]`, inner));
  return `${lo > 0 ? "…" : ""}${cs.slice(lo, hi + 1).map((c) => draw(c, 1)).join("")}${hi < cs.length - 1 ? "…" : ""}`;
}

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
  const title = edge("╭", "╮", visible(`🔐 ${v.tool}${who}`), m.count > 1 ? `1/${m.count}` : "", width, style, style.title);

  let detail = wrapTextWithAnsi(visible(v.detail, true), inner);
  if (detail.length > DETAIL_LINES) {
    detail = detail.slice(0, DETAIL_LINES);
    // Reserve a column so the ellipsis always fits, even on a full-width line.
    detail[DETAIL_LINES - 1] = `${plainCut(detail[DETAIL_LINES - 1] ?? "", inner - 1).replace(/…$/, "")}…`;
  }
  const lines = detail.map((l) => row(l));
  if (v.reasons.length) lines.push(row(style.dim(plainCut(visible(`why: ${v.reasons.join("; ")}`), inner))));

  const cs = ORDER.filter((c) => v.choices.includes(c));
  lines.push(row(buttonsLine(cs, m.selected, inner, style)));

  const footer = m.answering ? "answering…" : m.live(editorEmpty) ? "←/→ select · Enter answer" : "Tab to answer";
  return [title, ...lines, edge("╰", "╯", footer, "", width, style, style.dim)];
}
