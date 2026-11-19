export interface IncomingMeta {
  authorId: string;
  authorIsBot: boolean;
  isDM: boolean;
  channelId: string;
  parentChannelId: string | null;
  mentionsBot: boolean;
}

export function shouldHandle(m: IncomingMeta, ownerId: string, channels: readonly string[]): boolean {
  if (m.authorIsBot || m.authorId !== ownerId) return false;
  if (m.isDM || m.mentionsBot) return true;
  return channels.includes(m.channelId) || (m.parentChannelId !== null && channels.includes(m.parentChannelId));
}

export function placeKey(m: IncomingMeta): string {
  if (m.isDM) return `discord:dm-${m.channelId}`;
  if (m.parentChannelId !== null) return `discord:thread-${m.channelId}`;
  return `discord:channel-${m.channelId}`;
}

export function stripBotMention(content: string, botId: string): string {
  return content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
}

const pad = (n: number) => String(n).padStart(2, "0");

/** `YYYYMMDD-HHMMSS-<name>` in local time, with path separators and control characters replaced by `_`. */
export function inboxName(now: Date, original: string): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  // eslint-disable-next-line no-control-regex
  const safe = original.replace(/[/\\\u0000-\u001f\u007f]/g, "_");
  return `${stamp}-${safe}`;
}
