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

export interface StatusStyle {
  rule(s: string): string;
  session(s: string): string;
  dim(s: string): string;
}

const PLAIN: StatusStyle = { rule: (s) => s, session: (s) => s, dim: (s) => s };

const clock = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;

/** The divider line, exactly `width` columns: `── <left> ─…─ <right> ──`. Unstyled when `style` is omitted. */
export function statusLine(view: StatusView | undefined, width: number, now: Date, style: StatusStyle = PLAIN): string {
  const prefix = view?.session ? `${view.session.short}:` : "";
  let title = view?.session ? view.session.title : "new session";
  let model = view ? (view.model.includes("/") ? view.model.slice(view.model.indexOf("/") + 1) : view.model) : "";
  const count = (n: number | null | undefined) => (n == null ? "?" : compactCount(n));
  const tail = view
    ? ` · ${count(view.contextTokens)}/${count(view.contextWindow)} · ${clock(now)}`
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
