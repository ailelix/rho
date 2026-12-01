import { shouldHandle as sharedShouldHandle } from "../shared/place-rules.ts";

export interface IncomingMeta {
  authorId: string;
  authorIsBot: boolean;
  isDM: boolean;
  channelId: string;
  parentChannelId: string | null;
  mentionsBot: boolean;
}

export function shouldHandle(m: IncomingMeta, ownerId: string, channels: readonly string[]): boolean {
  return sharedShouldHandle({
    fromOwner: m.authorId === ownerId,
    fromBot: m.authorIsBot,
    direct: m.isDM,
    addressed: m.mentionsBot,
    listed: channels.includes(m.channelId) || (m.parentChannelId !== null && channels.includes(m.parentChannelId)),
  });
}

export function placeKey(m: IncomingMeta): string {
  if (m.isDM) return `discord:dm-${m.channelId}`;
  if (m.parentChannelId !== null) return `discord:thread-${m.channelId}`;
  return `discord:channel-${m.channelId}`;
}

export function stripBotMention(content: string, botId: string): string {
  return content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
}
