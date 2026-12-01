import { bareRef, formatModelFacts, pageCount, type PickerState } from "../shared/model-list.ts";
import { escapeHtml } from "../shared/markdown.ts";
import type { TgInlineKeyboardButton, TgInlineKeyboardMarkup } from "./api.ts";

export const TG_PICKER_PAGE = 8;

export interface TelegramPickerState extends PickerState {
  screen: "providers" | "models";
}

export type TgPickerAction = "prov" | "model" | "prev" | "next" | "back" | "refresh" | "reset";
const ACTIONS: readonly TgPickerAction[] = ["prov", "model", "prev", "next", "back", "refresh", "reset"];

export function pickerCallbackData(id: string, action: TgPickerAction, arg = ""): string {
  return `mp:${id}:${action}:${arg}`;
}

export function parsePickerCallback(data: string): { id: string; action: TgPickerAction; arg: string } | undefined {
  const m = /^mp:([0-9a-z]+):([a-z]+):(.*)$/.exec(data);
  if (!m || !(ACTIONS as readonly string[]).includes(m[2]!)) return undefined;
  return { id: m[1]!, action: m[2] as TgPickerAction, arg: m[3]! };
}

const cut = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** Builds the Telegram HTML text + inline keyboard for the current picker screen. */
export function pickerView(id: string, s: TelegramPickerState): { html: string; reply_markup: TgInlineKeyboardMarkup } {
  const rows: TgInlineKeyboardButton[][] = [];
  const lines: string[] = [`🤖 Model: <b>${escapeHtml(s.current)}</b>`];

  if (!s.providers.length) {
    lines.push("No provider with credentials has models to list.");
    rows.push([
      { text: "↻ Refresh", callback_data: pickerCallbackData(id, "refresh") },
      { text: "Reset", callback_data: pickerCallbackData(id, "reset") },
    ]);
    return { html: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
  }

  if (s.screen === "providers") {
    lines.push("Choose a provider:");
    const provButtons: TgInlineKeyboardButton[] = s.providers.map((p, i) => ({
      text: cut(`${p.name === p.id ? p.id : `${p.name} (${p.id})`} (${p.models.length})`, 40),
      callback_data: pickerCallbackData(id, "prov", String(i)),
    }));
    for (let i = 0; i < provButtons.length; i += 2) {
      rows.push(provButtons.slice(i, i + 2));
    }
    rows.push([
      { text: "↻ Refresh", callback_data: pickerCallbackData(id, "refresh") },
      { text: "Reset", callback_data: pickerCallbackData(id, "reset") },
    ]);
    return { html: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
  }

  const prov = s.providers[s.provider];
  const pages = pageCount(prov, TG_PICKER_PAGE);
  const page = Math.min(Math.max(0, s.page), pages - 1);
  const provLabel = prov ? (prov.name === prov.id ? prov.id : `${prov.name} (${prov.id})`) : "?";
  lines.push(`Provider: <b>${escapeHtml(provLabel)}</b> — page ${page + 1}/${pages}`);
  if (prov?.error) lines.push(`⚠️ ${escapeHtml(prov.id)}: ${escapeHtml(cut(prov.error, 300))}`);

  const models = prov?.models.slice(page * TG_PICKER_PAGE, (page + 1) * TG_PICKER_PAGE) ?? [];
  const curBare = bareRef(s.current);
  for (const [i, m] of models.entries()) {
    const idx = page * TG_PICKER_PAGE + i;
    const facts = formatModelFacts(m);
    const mark = m.ref === curBare ? "✓ " : "";
    const label = cut(`${mark}${m.id}${facts ? ` (${facts})` : ""}`, 60);
    rows.push([{ text: label, callback_data: pickerCallbackData(id, "model", String(idx)) }]);
  }

  const nav: TgInlineKeyboardButton[] = [];
  if (page > 0) nav.push({ text: "‹", callback_data: pickerCallbackData(id, "prev") });
  if (page < pages - 1) nav.push({ text: "›", callback_data: pickerCallbackData(id, "next") });
  nav.push({ text: "« Providers", callback_data: pickerCallbackData(id, "back") });
  nav.push({ text: "↻", callback_data: pickerCallbackData(id, "refresh") });
  rows.push(nav);
  rows.push([{ text: "Reset", callback_data: pickerCallbackData(id, "reset") }]);

  return { html: lines.join("\n"), reply_markup: { inline_keyboard: rows } };
}
