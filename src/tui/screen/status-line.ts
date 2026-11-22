import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { StatusView } from "../../gateway/platform.ts";

/** 950, 1k, 12.3k, 200k, 1M, 1.5M: one decimal at most, `.0` dropped. */
export function compactCount(n: number): string {
  const one = (v: number, unit: string) => `${String(Math.round(v * 10) / 10)}${unit}`;
  if (n < 1000) return String(n);
  const k = Math.round(n / 100) / 10;
  // 999.95k rounds to 1000k, which reads better as 1M.
  if (k < 1000) return one(n / 1000, "k");
  return one(n / 1_000_000, "M");
}

/**
 * `s` cut to at most `max` columns, ending in "…" when cut. truncateToWidth brackets the ellipsis in SGR
 * resets; plain text must stay plain, as the style owns colour.
 */
export function plainCut(s: string, max: number): string {
  return truncateToWidth(s, max, "…").replaceAll("\x1b[0m", "");
}

/**
 * Makes control characters visible: a call, a reply or a session title is model-written text and must not carry
 * terminal escapes (an SGR "conceal" would hide part of a command from the prompt) or tabs that shift a border.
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

export interface StatusStyle {
  rule(s: string): string;
  session(s: string): string;
  dim(s: string): string;
}

const PLAIN: StatusStyle = { rule: (s) => s, session: (s) => s, dim: (s) => s };

const clock = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** The plan's step count and in-progress step, as the status line shows it, cut to `max` columns. */
function planText(plan: { text: string; status: string }[], max: number): string | undefined {
  const at = plan.findIndex((s) => s.status === "in_progress");
  if (at < 0) return undefined;
  const head = `${at + 1}/${plan.length} `;
  return `${head}${plainCut(visible(plan[at]!.text), Math.max(1, max - visibleWidth(head)))}`;
}

/** The divider line, exactly `width` columns: `── <left> ─…─ <right> ──`. Unstyled when `style` is omitted. */
export function statusLine(view: StatusView | undefined, width: number, now: Date, style: StatusStyle = PLAIN): string {
  const prefix = view?.session ? `${view.session.short}:` : "";
  // A title is model-written, and the model is config text: neither may drive the terminal.
  let title = view?.session ? visible(view.session.title) : "new session";
  let model = view ? visible(view.model.includes("/") ? view.model.slice(view.model.indexOf("/") + 1) : view.model) : "";
  const count = (n: number | null | undefined) => (n == null ? "?" : compactCount(n));
  // The step shares the right side's budget: half of what is left after the model and the counts.
  const step = view?.plan
    ? planText(view.plan, Math.max(8, Math.floor((width - visibleWidth(model) - 24) / 2)))
    : undefined;
  const tail = view
    ? ` · ${step ? `${step} · ` : ""}${count(view.contextTokens)}/${count(view.contextWindow)} · ${clock(now)}`
    : clock(now);

  // "── " + left + " " + at least one fill dash + " " + right + " ──".
  const chrome = 3 + 1 + 1 + 1 + 3;
  const room = () => width - chrome - visibleWidth(prefix) - visibleWidth(title) - visibleWidth(model) - visibleWidth(tail);
  const cut = (s: string, by: number) => plainCut(s, Math.max(1, visibleWidth(s) - by));

  if (room() < 0) title = cut(title, -room());
  if (room() < 0 && model) model = cut(model, -room());
  if (room() < 0) {
    return truncateToWidth(`── ${prefix}${title} ─ ${model}${tail} ──`, width);
  }

  const left = prefix ? style.session(`${prefix}${title}`) : style.dim(title);
  const right = style.dim(`${model}${tail}`);
  return `${style.rule("── ")}${left}${style.rule(` ${"─".repeat(room() + 1)} `)}${right}${style.rule(" ──")}`;
}
