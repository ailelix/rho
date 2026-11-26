import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { ApprovalChoice, ApprovalView } from "../../gateway/platform.ts";

const LIMIT = 2000;
const PREFIX = "rho-approval";
const CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];
const BUTTONS: Record<ApprovalChoice, { label: string; style: ButtonStyle }> = {
  once: { label: "Allow once", style: ButtonStyle.Success },
  session: { label: "Allow for session", style: ButtonStyle.Primary },
  always: { label: "Always allow", style: ButtonStyle.Secondary },
  deny: { label: "Deny", style: ButtonStyle.Danger },
};

/** The prompt as Discord text, at most 2000 characters: every variable-length part is clipped to fit. */
const clip = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`);

const REASONS_MAX = 600;
const ESCALATED_MAX = 300;
const RULES_MAX = 400;
const TITLE_MAX = 100;
/** "Always allowed" lists every saved rule, so the settle outcome needs its own cap. */
const OUTCOME_MAX = 400;

/** A backtick followed by another gets a zero-width space, so no text can close a code block early. */
const escapeFence = (s: string): string => s.replace(/`(?=`)/g, "`\u200b");

/**
 * Splits a complete `fullDetail` string into Discord messages of at most `maxLen` characters, each a code block
 * with approvalText's backtick escaping: a file named `||x||` or a fence in the list is shown, never rendered.
 */
export function fullDetailMessages(text: string, maxLen = 1900): string[] {
  const room = maxLen - 8; // "```\n" + body + "\n```"
  const chunks: string[] = [];
  let cur = "";
  const pushLine = (line: string) => {
    if (line.length <= room) {
      if (cur === "") cur = line;
      else if (cur.length + 1 + line.length <= room) cur += `\n${line}`;
      else { chunks.push(cur); cur = line; }
      return;
    }
    if (cur !== "") { chunks.push(cur); cur = ""; }
    for (let i = 0; i < line.length; i += room) chunks.push(line.slice(i, i + room));
  };
  for (const line of escapeFence(text).split("\n")) pushLine(line);
  if (cur !== "") chunks.push(cur);
  return chunks.map((c) => `\`\`\`\n${c}\n\`\`\``);
}

/** More than this many full-detail messages are sent as one attachment instead. */
export const FULL_DETAIL_MAX_MESSAGES = 5;

/** What to post before an install prompt: up to five fenced messages, or one message with the whole list attached. */
export function fullDetailPosts(text: string): { content: string; files?: AttachmentBuilder[] }[] {
  const chunks = fullDetailMessages(text);
  if (chunks.length <= FULL_DETAIL_MAX_MESSAGES) return chunks.map((content) => ({ content }));
  return [{ content: "Full list attached.", files: [new AttachmentBuilder(Buffer.from(text, "utf8"), { name: "install-list.txt" })] }];
}

/** `s` cut to at most `n` UTF-16 units without splitting a surrogate pair. */
function headOf(s: string, n: number): string {
  const t = s.slice(0, Math.max(0, n));
  return /[\uD800-\uDBFF]$/.test(t) ? t.slice(0, -1) : t;
}

/**
 * The escaped detail within `budget`. An install prompt (`rho's list:` second, `Coverage:` and the tag last) is cut
 * from inside its report, the indented lines just before `Coverage:`, and then from the end of rho's list, never from
 * its tail. installPromptText bounds the compact detail on the escaped measure, so this is a last resort. Any other
 * detail is cut at its end.
 */
function fitDetail(detail: string, budget: number): string {
  if (detail.length <= budget) return detail;
  const lines = detail.split("\n");
  const cov = lines.findLastIndex((l) => l.startsWith("Coverage: "));
  const install = lines[1] === "rho's list:" && cov >= 2 && lines.slice(cov + 1).every((l) => l === "(full list above)");
  if (!install) return `${headOf(detail, budget - 1)}…`;
  let start = cov;
  while (start > 2 && (lines[start - 1]!.startsWith("  ") || lines[start - 1] === "")) start--;
  const before = lines.slice(0, start).join("\n");
  const report = lines.slice(start, cov).join("\n");
  const after = lines.slice(cov).join("\n");
  // Room for the report once rho's list and the tail are kept: before + "\n" + report + "…" + "\n" + after.
  const room = budget - before.length - after.length - 3;
  if (report !== "" && room >= 0) return `${before}\n${headOf(report, room)}…\n${after}`;
  // Even without its report, rho's list is too long here: cut the list's end, keep the tail.
  return `${headOf(before, Math.max(0, budget - after.length - 2))}…\n${after}`;
}

export function approvalText(view: ApprovalView, outcome?: string): string {
  const always = view.choices.includes("always");
  const scopes = always
    ? ` [${["once", "session", "always"].filter((c) => view.choices.includes(c as ApprovalChoice)).join("|")}]`
    : "";
  const label = view.session && view.attached === false ? `**${clip(view.session.title, TITLE_MAX)}** (${view.session.short})\n` : "";
  const head = `${label}🔐 **Approval needed:** \`${view.tool}\``;
  const tail = [
    `**Why:** ${clip(view.reasons.join("; "), REASONS_MAX)}`,
    ...(view.escalated ? [`**The approval model escalated:** ${clip(view.escalated, ESCALATED_MAX)}`] : []),
    always
      ? `**Always allow saves:** ${clip(view.alwaysRules.map((r) => `\`${r}\``).join(", "), RULES_MAX)}`
      : "This call can only be allowed once.",
    `Buttons, \`/approval${scopes}\`, or \`/deny\`.`,
  ].join("\n");
  const end = outcome ? `\n\n${clip(outcome, OUTCOME_MAX)}` : "";
  // head + "\n```\n" + detail + "\n```\n" + tail + end. Every part but the detail has a fixed cap, and the
  // detail takes whatever is left, so these maxima sum below LIMIT and the detail can go empty but never negative.
  const budget = LIMIT - (head.length + 5 + 5 + tail.length + end.length);
  const detail = fitDetail(escapeFence(view.detail), budget);
  return `${head}\n\`\`\`\n${detail}\n\`\`\`\n${tail}${end}`;
}

export function approvalButtonId(id: string, choice: ApprovalChoice): string {
  return `${PREFIX}:${id}:${choice}`;
}

export function approvalButtons(view: ApprovalView): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();
  for (const choice of CHOICES.filter((c) => view.choices.includes(c))) {
    const { label, style } = BUTTONS[choice];
    row.addComponents(new ButtonBuilder().setCustomId(approvalButtonId(view.id, choice)).setLabel(label).setStyle(style));
  }
  return row;
}

export function parseApprovalButton(customId: string): { id: string; choice: ApprovalChoice } | null {
  const m = /^rho-approval:(.+):([a-z]+)$/.exec(customId);
  const choice = CHOICES.find((c) => c === m?.[2]);
  return m && choice ? { id: m[1]!, choice } : null;
}
