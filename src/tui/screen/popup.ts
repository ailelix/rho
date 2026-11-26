import { isKeyRelease, isKeyRepeat, matchesKey, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { ApprovalChoice, ApprovalView } from "../../gateway/platform.ts";
import { plainCut, visible } from "./status-line.ts";

/**
 * Enter is ignored this long after an arm event: a prompt became the shown one, Tab moved in, or the screen called
 * `rearm()` because the popup fits the terminal again. So a key already in flight cannot answer.
 */
export const ARM_MS = 500;
/**
 * The arm after the editor is submitted or emptied: longer than any keyboard's repeat delay (GNOME 500 ms,
 * KDE/Sway/Hyprland 600, X11 660), so the first repeat of the Enter that sent a draft still lands inside it.
 * Every Enter inside an arm (this one or ARM_MS) restarts it with the same length, so a held Enter keeps waiting
 * however long it is held.
 */
export const SEND_ARM_MS = 1200;
/** The narrowest terminal the popup is drawn in; below it nothing of the prompt is on screen. */
export const MIN_WIDTH = 12;
/** The most detail lines shown; a longer command is cut so the status line and editor stay on screen. */
export const DETAIL_LINES = 6;
/** The most lines the popup takes: its title, the detail, `why:`, the buttons and the footer. */
export const POPUP_LINES = DETAIL_LINES + 4;

/**
 * "none" is a key release: it changes nothing. "repeat" is a held key (Kitty protocol): the popup eats it while
 * live and otherwise leaves it to the editor, and it can never answer anything.
 */
export type PopupKey = "left" | "right" | "enter" | "tab" | "escape" | "other" | "repeat" | "none";

const KEYS: [PopupKey, string][] = [
  ["left", "left"],
  ["right", "right"],
  ["enter", "enter"],
  ["tab", "tab"],
  ["escape", "escape"],
];

/**
 * Exactly one key press of these, else "other". A bracketed paste arrives as one string and is never a key,
 * so pasted text (even with a newline in it) can never answer a prompt. A key release is not a press, and a
 * repeat (a held key, Kitty protocol) is not one either, so a held Enter cannot answer.
 */
export function classifyKey(data: string): PopupKey {
  if (isKeyRelease(data)) return "none";
  if (isKeyRepeat(data)) return "repeat";
  // Ctrl+J is the editor's newline key; in legacy mode matchesKey would call it Enter.
  if (data.startsWith("\x1b[200~") || data === "\n") return "other";
  for (const [k, id] of KEYS) if (matchesKey(data, id as Parameters<typeof matchesKey>[1])) return k;
  return "other";
}

export type PopupAction =
  | { kind: "answer"; id: string; choice: ApprovalChoice }
  | { kind: "consume" } // the popup took the key; the editor must not see it
  | { kind: "pass" }; // the editor gets the key

/** What the popup needs to know about the editor at a key. */
export interface KeyContext {
  /** The editor holds no text. */
  editorEmpty: boolean;
  /** The editor holds a slash command: Tab is its completion key then, never the way into the popup. */
  slashDraft: boolean;
  /** The editor's autocomplete dropdown is open. */
  menuOpen: boolean;
}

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
  /** The arm in effect: Enter waits `armMs` from `armedAt`. */
  private armedAt = 0;
  private armMs = ARM_MS;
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

  /**
   * Starts an arm of `ms`: the screen says the keys came back (a draft was sent or the editor emptied: SEND_ARM_MS;
   * the popup fits again: ARM_MS). An arm that would end sooner than the one in effect leaves that one alone.
   */
  rearm(ms: number = ARM_MS): void {
    const t = this.now();
    if (t + ms >= this.armedAt + this.armMs) {
      this.armedAt = t;
      this.armMs = ms;
    }
  }

  private show(): void {
    this.rearm(ARM_MS);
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

  key(k: PopupKey, ctx: KeyContext): PopupAction {
    const shown = this.shown;
    if (!shown || k === "none") return PASS;
    // An open dropdown owns Tab and the arrows, so it takes back the keys Tab gave the popup.
    if (ctx.menuOpen) this.tabbedIn = false;
    return this.press(k, ctx, shown);
  }

  private press(k: PopupKey, ctx: KeyContext, shown: ApprovalView): PopupAction {
    if (!this.live(ctx.editorEmpty)) {
      if (k === "repeat") return PASS;
      // Tab is the way in while a draft is being written, unless the draft is a command (Tab completes it there,
      // whether or not its dropdown is open yet) or a dropdown owns it.
      if (k === "tab" && !ctx.slashDraft && !ctx.menuOpen) {
        this.tabbedIn = true;
        this.rearm(ARM_MS);
        return CONSUME;
      }
      return PASS;
    }
    switch (k) {
      case "repeat":
        return CONSUME;
      case "left":
      case "right": {
        const cs = this.choices();
        const at = this.cursor ? cs.indexOf(this.cursor) : 0;
        this.cursor = cs[Math.min(cs.length - 1, Math.max(0, at + (k === "right" ? 1 : -1)))];
        return CONSUME;
      }
      case "enter": {
        // An Enter inside the arm restarts it, so a held Enter keeps waiting however long it is held.
        if (this.now() - this.armedAt < this.armMs) {
          this.armedAt = this.now();
          return CONSUME;
        }
        if (this.inFlight || !this.cursor) return CONSUME;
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

/** The footer while the popup is drawn but the terminal has too few rows for it, the status line and the editor. */
export const TOO_SMALL = "too small to answer here; use /approval or /deny";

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

/** The bordered box, every line exactly `width` columns and at most POPUP_LINES of them. Empty when nothing is shown. */
function infoLines(v: ApprovalView): string[] {
  return [
    ...(v.reasons.length ? [`why: ${v.reasons.join("; ")}`] : []),
    ...(v.escalated ? [`The approval model escalated: ${v.escalated}`] : []),
    ...(v.choices.includes("always") && v.alwaysRules.length ? [`Always allow saves: ${v.alwaysRules.join(", ")}`] : []),
  ];
}

/** Whether `v.detail` is longer than the popup box can show at `width`. */
export function popupDetailOverflows(v: ApprovalView, width: number): boolean {
  if (width < MIN_WIDTH) return false;
  const inner = width - 4;
  const cap = Math.min(DETAIL_LINES, POPUP_LINES - 3 - infoLines(v).length);
  if (cap <= 0) return true;
  return wrapTextWithAnsi(visible(v.detail, true), inner).length > cap;
}

export function popupLines(
  m: PopupModel,
  width: number,
  editor: Pick<KeyContext, "editorEmpty" | "slashDraft"> & { fits?: boolean },
  style: PopupStyle = PLAIN,
): string[] {
  const v = m.shown;
  if (!v || width < MIN_WIDTH) return [];
  const inner = width - 4;
  const row = (content: string) => `${style.border("│ ")}${pad(content, inner)}${style.border(" │")}`;

  const who = v.session ? ` · ${v.session.short}:${v.session.title}` : "";
  const title = edge("╭", "╮", visible(`🔐 ${v.tool}${who}`), m.count > 1 ? `1/${m.count}` : "", width, style, style.title);

  // One line each, as Discord shows them: why it was asked, why the approval model escalated, what Always allow saves.
  const info = infoLines(v);
  // The detail gives up lines to them, so the popup stays within its cap: title, buttons and footer are the 3.
  const cap = Math.min(DETAIL_LINES, POPUP_LINES - 3 - info.length);
  let detail = wrapTextWithAnsi(visible(v.detail, true), inner);
  if (detail.length > cap) {
    const tag = v.fullDetail ? "(full list above)" : "(full text above)";
    if (cap <= 1) {
      detail = [style.dim(plainCut(tag, inner))];
    } else {
      detail = detail.slice(0, cap - 1);
      // Reserve a column so the ellipsis always fits, even on a full-width line.
      detail[cap - 2] = `${plainCut(detail[cap - 2] ?? "", inner - 1).replace(/…$/, "")}…`;
      detail.push(style.dim(plainCut(tag, inner)));
    }
  }
  const lines = detail.map((l) => row(l));
  for (const l of info) lines.push(row(style.dim(plainCut(visible(l), inner))));

  const cs = ORDER.filter((c) => v.choices.includes(c));
  lines.push(row(buttonsLine(cs, m.selected, inner, style)));

  const footer = m.answering
    ? "answering…"
    : editor.fits === false
      ? TOO_SMALL
      : m.live(editor.editorEmpty)
        ? "←/→ select · Enter answer"
        : editor.slashDraft
          ? "empty the editor to answer"
          : "Tab to answer";
  return [title, ...lines, edge("╰", "╯", footer, "", width, style, style.dim)];
}
