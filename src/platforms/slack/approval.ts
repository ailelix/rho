import type { ApprovalChoice, ApprovalView } from "../../approval/view.ts";
import { approvalText } from "../shared/approval-text.ts";
import { markdownToSlackMrkdwn } from "./format.ts";

const CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];
const LABELS: Record<ApprovalChoice, { text: string; style?: "primary" | "danger" }> = {
  once: { text: "Allow once", style: "primary" },
  session: { text: "Allow for session" },
  always: { text: "Always allow" },
  deny: { text: "Deny", style: "danger" },
};

const ACTION_PREFIX = "rho-approval:";
/** Slack Block Kit section mrkdwn limit is 3000 characters. */
const SLACK_SECTION_LIMIT = 2900;

export function approvalActionId(choice: ApprovalChoice): string {
  return `${ACTION_PREFIX}${choice}`;
}

export function parseApprovalAction(actionId: string, value: string): { id: string; choice: ApprovalChoice } | null {
  if (!actionId.startsWith(ACTION_PREFIX) || !value) return null;
  const rawChoice = actionId.slice(ACTION_PREFIX.length);
  const choice = CHOICES.find((c) => c === rawChoice);
  return choice ? { id: value, choice } : null;
}

export function approvalBlocks(view: ApprovalView): { text: string; blocks: unknown[] } {
  const md = approvalText(view, undefined, { limit: SLACK_SECTION_LIMIT, commandPrefix: "/rho " });
  const mrkdwn = markdownToSlackMrkdwn(md).slice(0, 3000);
  const elements = CHOICES
    .filter((c) => view.choices.includes(c))
    .map((choice) => ({
      type: "button",
      text: { type: "plain_text", text: LABELS[choice].text },
      action_id: approvalActionId(choice),
      value: view.id,
      ...(LABELS[choice].style ? { style: LABELS[choice].style } : {}),
    }));
  return {
    text: md,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: mrkdwn } },
      { type: "actions", elements },
    ],
  };
}

export function settledApprovalText(view: ApprovalView, outcome: string): string {
  const md = approvalText(view, outcome, { limit: SLACK_SECTION_LIMIT, commandPrefix: "/rho " });
  return markdownToSlackMrkdwn(md);
}
