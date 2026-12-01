import { ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle } from "discord.js";
import type { ApprovalChoice, ApprovalView } from "../../approval/view.ts";
import { FULL_DETAIL_MAX_MESSAGES, fullDetailMessages } from "../shared/approval-text.ts";

const PREFIX = "rho-approval";
const CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];
const BUTTONS: Record<ApprovalChoice, { label: string; style: ButtonStyle }> = {
  once: { label: "Allow once", style: ButtonStyle.Success },
  session: { label: "Allow for session", style: ButtonStyle.Primary },
  always: { label: "Always allow", style: ButtonStyle.Secondary },
  deny: { label: "Deny", style: ButtonStyle.Danger },
};

/** What to post before an install prompt: up to five fenced messages, or one message with the whole list attached. */
export function fullDetailPosts(text: string): { content: string; files?: AttachmentBuilder[] }[] {
  const chunks = fullDetailMessages(text);
  if (chunks.length <= FULL_DETAIL_MAX_MESSAGES) return chunks.map((content) => ({ content }));
  return [{ content: "Full list attached.", files: [new AttachmentBuilder(Buffer.from(text, "utf8"), { name: "install-list.txt" })] }];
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
