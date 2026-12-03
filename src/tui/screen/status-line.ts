import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { StatusView } from "../../gateway/platform.ts";
import { compactCount, visible } from "../../utils/visible.ts";

export { compactCount, visible };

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
  spinner?(s: string): string;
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
export function statusLine(
  view: StatusView | undefined,
  width: number,
  now: Date,
  style: StatusStyle = PLAIN,
  spinnerChar?: string,
): string {
  const prefix = view?.session ? `${visible(view.session.short)}:` : "";
  // A title is model-written, and the model is config text: neither may drive the terminal.
  let title = view?.session ? visible(view.session.title) : "new session";
  const running = Boolean(view?.running);
  const spin = running ? (spinnerChar ?? "⠋") : "";
  const subText = running && view?.subagents && view.subagents > 0
    ? ` +${view.subagents} sub${view.acpSubagents ? ` (${view.acpSubagents} ACP)` : ""}`
    : "";
  const activity = running ? ` ${spin}${subText}` : "";
  let model = view ? visible(view.model.includes("/") ? view.model.slice(view.model.indexOf("/") + 1) : view.model) : "";
  const count = (n: number | null | undefined) => (n == null ? "?" : compactCount(n));
  const goalText = view?.goal
    ? `🎯 ${view.goal.round}${view.goal.maxRounds > 0 ? `/${view.goal.maxRounds}` : ""}${view.goal.status === "active" ? "" : ` (${view.goal.status})`}`
    : undefined;
  // The step shares the right side's budget: half of what is left after the model and the counts.
  const step = view?.plan
    ? planText(view.plan, Math.max(8, Math.floor((width - visibleWidth(model) - 24) / 2)))
    : undefined;
  const tail = view
    ? ` · ${goalText ? `${goalText} · ` : ""}${step ? `${step} · ` : ""}${count(view.contextTokens)}/${count(view.contextWindow)} · ${clock(now)}`
    : clock(now);

  // "── " + left + " " + at least one fill dash + " " + right + " ──".
  const chrome = 3 + 1 + 1 + 1 + 3;
  const room = () =>
    width - chrome - visibleWidth(prefix) - visibleWidth(title) - visibleWidth(activity) - visibleWidth(model) - visibleWidth(tail);
  const cut = (s: string, by: number) => plainCut(s, Math.max(1, visibleWidth(s) - by));

  if (room() < 0) title = cut(title, -room());
  if (room() < 0 && model) model = cut(model, -room());
  if (room() < 0) {
    return truncateToWidth(`── ${prefix}${title}${activity} ─ ${model}${tail} ──`, width);
  }

  const spinStyled = spin ? ` ${(style.spinner ?? style.session)(spin)}` : "";
  const subStyled = subText ? style.dim(subText) : "";
  const left = prefix ? `${style.session(`${prefix}${title}`)}${spinStyled}${subStyled}` : `${style.dim(title)}${spinStyled}${subStyled}`;
  const right = style.dim(`${model}${tail}`);
  return `${style.rule("── ")}${left}${style.rule(` ${"─".repeat(room() + 1)} `)}${right}${style.rule(" ──")}`;
}
