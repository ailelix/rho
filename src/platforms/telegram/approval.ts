import type { ApprovalChoice, ApprovalView } from "../../approval/view.ts";
import type { TgInlineKeyboardButton, TgInlineKeyboardMarkup } from "./api.ts";

const CHOICES: readonly ApprovalChoice[] = ["once", "session", "always", "deny"];
const LABELS: Record<ApprovalChoice, string> = {
  once: "✅ Allow once",
  session: "🔁 Session",
  always: "♾️ Always",
  deny: "❌ Deny",
};

export function approvalCallbackData(id: string, choice: ApprovalChoice): string {
  const data = `ap:${id}:${choice}`;
  if (Buffer.byteLength(data, "utf8") > 64) {
    throw new Error(`Telegram callback_data exceeds 64 bytes: ${data}`);
  }
  return data;
}

export function approvalKeyboard(view: ApprovalView): TgInlineKeyboardMarkup {
  const buttons: TgInlineKeyboardButton[] = CHOICES
    .filter((c) => view.choices.includes(c))
    .map((choice) => ({
      text: LABELS[choice],
      callback_data: approvalCallbackData(view.id, choice),
    }));
  const rows: TgInlineKeyboardButton[][] = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push(buttons.slice(i, i + 2));
  }
  return { inline_keyboard: rows };
}

export function parseApprovalCallback(data: string): { id: string; choice: ApprovalChoice } | null {
  const m = /^ap:([^:]+):([a-z]+)$/.exec(data);
  if (!m) return null;
  const choice = CHOICES.find((c) => c === m[2]);
  return choice ? { id: m[1]!, choice } : null;
}
