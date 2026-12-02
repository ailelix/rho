import type { Command } from "../../gateway/commands.ts";
import { normalizeCommand } from "../shared/command-text.ts";
import { shouldHandle } from "../shared/place-rules.ts";
import type { TgBotCommand, TgChat, TgMessage } from "./api.ts";

export interface TelegramTarget {
  chatId: string;
  threadId?: number;
}

/** Builds a Telegram place key without the `telegram:` prefix. */
export function placeKey(chat: Pick<TgChat, "id" | "type">, threadId?: number, isTopic?: boolean): string {
  const cid = String(chat.id);
  if (chat.type === "private") return `dm-${cid}`;
  if (isTopic && threadId !== undefined) return `topic-${cid}/${threadId}`;
  return `group-${cid}`;
}

/** Parses a Router place ID (`telegram:dm-…`, `telegram:group-…`, `telegram:topic-<chat>/<thread>`). */
export function parsePlaceId(placeId: string): TelegramTarget | undefined {
  if (!placeId.startsWith("telegram:")) return undefined;
  const rest = placeId.slice("telegram:".length);
  const topic = /^topic-(-?\d+)\/(\d+)$/.exec(rest);
  if (topic) return { chatId: topic[1]!, threadId: Number(topic[2]!) };
  const plain = /^(?:dm|group)-(-?\d+)$/.exec(rest);
  if (plain) return { chatId: plain[1]! };
  return undefined;
}

export function placeTitle(chat: Pick<TgChat, "id" | "type" | "title">, threadId?: number, topicName?: string): string {
  if (chat.type === "private") return "DM";
  const group = chat.title || String(chat.id);
  if (threadId !== undefined) return `${group} › ${topicName || `topic ${threadId}`}`;
  return group;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** True when a group message mentions rho, replies to one of rho's messages, or invokes a bot command for rho. */
export function isBotAddressed(m: TgMessage, botId: number, botUsername: string): boolean {
  if (m.reply_to_message?.from?.id === botId) return true;
  const raw = m.text ?? m.caption ?? "";
  const entities = m.entities ?? m.caption_entities ?? [];
  const lowerBot = botUsername.toLowerCase();

  for (const e of entities) {
    if (e.type === "text_mention" && e.user?.id === botId) return true;
    if (e.type === "mention") {
      const slice = raw.slice(e.offset, e.offset + e.length);
      if (slice.toLowerCase() === `@${lowerBot}`) return true;
    }
    if (e.type === "bot_command" && e.offset === 0) {
      const slice = raw.slice(0, e.length);
      const at = slice.indexOf("@");
      if (at === -1 || slice.slice(at + 1).toLowerCase() === lowerBot) return true;
    }
  }
  return false;
}

export function shouldHandleMessage(
  m: TgMessage,
  ownerId: string,
  chats: readonly string[],
  botId: number,
  botUsername: string,
): boolean {
  if (!m.from) return false;
  if (m.chat.type === "channel") return false;
  const direct = m.chat.type === "private";
  return shouldHandle({
    fromOwner: String(m.from.id) === ownerId,
    fromBot: m.from.is_bot,
    direct,
    addressed: !direct && isBotAddressed(m, botId, botUsername),
    listed: chats.includes(String(m.chat.id)),
  });
}

/** Strips `@botUsername` mentions and normalizes `/cmd@botUsername` -> `/cmd`. */
export function cleanMessageText(raw: string, botUsername: string): string {
  let text = normalizeCommand(raw.trim(), { prefixes: ["/"], botName: botUsername });
  if (botUsername) {
    // Tidy only the horizontal spaces adjacent to a removed @bot mention, preserving newlines and indentation elsewhere.
    const re = new RegExp(`(^|\\n|[ \\t]+)@${escapeRegExp(botUsername)}(?=$|\\s|[.,!?:;])([ \\t]*)`, "gi");
    text = text.replace(re, (_m, pre: string, post: string) => {
      if (pre === "" || pre === "\n") return pre;
      return post ? " " : "";
    }).trim();
  }
  return text;
}

const TG_CMD_RE = /^[a-z0-9_]{1,32}$/;

/** Filters registry commands and aliases for Telegram's `setMyCommands` (max 100 entries, `[a-z0-9_]{1,32}`, 256-char descriptions). */
export function filterCommandsForMenu(commands: readonly Command[]): { valid: TgBotCommand[]; skipped: string[] } {
  const valid: TgBotCommand[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const c of commands) {
    for (const name of [c.name, ...c.aliases]) {
      if (seen.has(name)) continue;
      seen.add(name);
      if (!TG_CMD_RE.test(name)) {
        skipped.push(name);
        continue;
      }
      if (valid.length >= 100) {
        skipped.push(name);
        continue;
      }
      const desc = (c.description || name).trim().slice(0, 256) || name;
      valid.push({ command: name, description: desc });
    }
  }
  return { valid, skipped };
}
