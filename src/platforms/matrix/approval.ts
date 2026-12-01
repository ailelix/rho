import type { ApprovalChoice, ApprovalView } from "../../approval/view.ts";
import { approvalText } from "../shared/approval-text.ts";

const CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];

export const REACTION_FOR_CHOICE: Record<ApprovalChoice, string> = {
  once: "✅",
  session: "🔁",
  always: "♾️",
  deny: "❌",
};

const LABELS: Record<ApprovalChoice, string> = {
  once: "✅ once",
  session: "🔁 for this session",
  always: "♾️ always",
  deny: "❌ deny",
};

/** Strips Unicode variation selectors (e.g. U+FE0F) so `♾️` and `♾` compare equal. */
export function normalizeReactionKey(key: string): string {
  return key.replace(/[\uFE0E\uFE0F]/g, "").trim();
}

const KEY_TO_CHOICE = new Map<string, ApprovalChoice>(
  CHOICES.map((c) => [normalizeReactionKey(REACTION_FOR_CHOICE[c]), c]),
);

export function choiceForReaction(key: string): ApprovalChoice | undefined {
  return KEY_TO_CHOICE.get(normalizeReactionKey(key));
}

export function offeredReactions(view: ApprovalView): string[] {
  return CHOICES.filter((c) => view.choices.includes(c)).map((c) => REACTION_FOR_CHOICE[c]);
}

export function matrixApprovalText(view: ApprovalView, outcome?: string): string {
  const offered = CHOICES.filter((c) => view.choices.includes(c));
  const reactLine = `React ${offered.map((c) => LABELS[c]).join(" · ")}`;
  const always = view.choices.includes("always");
  const scopes = always
    ? ` [${["once", "session", "always"].filter((c) => view.choices.includes(c as ApprovalChoice)).join("|")}]`
    : "";
  const hint = `${reactLine} (or \`!approval${scopes}\` / \`!deny\`).`;
  return approvalText(view, outcome, { limit: 8000, commandPrefix: "!", hint });
}
