import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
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

/** Splits a complete `fullDetail` string into plain Discord messages, each at most `maxLen` characters. */
export function fullDetailMessages(text: string, maxLen = 1900): string[] {
  const chunks: string[] = [];
  let cur = "";
  const pushLine = (line: string) => {
    if (line.length <= maxLen) {
      if (cur === "") cur = line;
      else if (cur.length + 1 + line.length <= maxLen) cur += `\n${line}`;
      else { chunks.push(cur); cur = line; }
      return;
    }
    if (cur !== "") { chunks.push(cur); cur = ""; }
    for (let i = 0; i < line.length; i += maxLen) {
      chunks.push(line.slice(i, i + maxLen));
    }
  };
  for (const line of text.split("\n")) pushLine(line);
  if (cur !== "") chunks.push(cur);
  return chunks;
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
  let detail = view.detail.replace(/`(?=`)/g, "`​");
  if (detail.length > budget) detail = `${detail.slice(0, Math.max(0, budget - 1))}…`;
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
