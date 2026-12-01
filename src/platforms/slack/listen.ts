import { shouldHandle } from "../shared/place-rules.ts";
import type { SlackMessageEvent } from "./api.ts";

export interface SlackTarget {
  channelId: string;
  threadTs?: string;
}

const IGNORED_SUBTYPES = new Set([
  "message_changed",
  "message_deleted",
  "bot_message",
  "channel_join",
  "channel_leave",
]);

/** Builds a Slack place key without the `slack:` prefix. */
export function placeKey(channelId: string, isDm: boolean, threadTs?: string, ts?: string): string {
  if (threadTs && threadTs !== ts) return `thread-${channelId}/${threadTs}`;
  if (isDm) return `dm-${channelId}`;
  return `channel-${channelId}`;
}

/** Parses a Router place ID (`slack:dm-…`, `slack:channel-…`, `slack:thread-<ch>/<ts>`). */
export function parsePlaceId(placeId: string): SlackTarget | undefined {
  if (!placeId.startsWith("slack:")) return undefined;
  const rest = placeId.slice("slack:".length);
  const thread = /^thread-([A-Z0-9]+)\/(.+)$/.exec(rest);
  if (thread) return { channelId: thread[1]!, threadTs: thread[2]! };
  const plain = /^(?:dm|channel)-([A-Z0-9]+)$/.exec(rest);
  if (plain) return { channelId: plain[1]! };
  return undefined;
}

export function isDmChannel(channelId: string, channelType?: string): boolean {
  return channelType === "im" || channelId.startsWith("D");
}

export function placeTitle(isDm: boolean, channelName: string | undefined, channelId: string, isThread: boolean): string {
  const base = isDm ? "DM" : `#${channelName || channelId}`;
  return isThread ? `thread in ${base}` : base;
}

export function shouldHandleEvent(
  ev: SlackMessageEvent,
  ownerId: string,
  channels: readonly string[],
  botUserId: string,
): boolean {
  if (ev.bot_id) return false;
  if (ev.subtype && IGNORED_SUBTYPES.has(ev.subtype)) return false;
  if (!ev.user || ev.user === botUserId) return false;
  const direct = isDmChannel(ev.channel, ev.channel_type);
  const addressed = ev.type === "app_mention" || Boolean(botUserId && ev.text?.includes(`<@${botUserId}`));
  return shouldHandle({
    fromOwner: ev.user === ownerId,
    fromBot: false,
    direct,
    addressed,
    listed: channels.includes(ev.channel),
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Strips `<@BOTID>`, decodes Slack links/channel refs, and unescapes `&amp;`, `&lt;`, `&gt;`. */
export function cleanSlackText(raw: string, botUserId: string): string {
  let text = raw;
  if (botUserId) {
    text = text.replace(new RegExp(`<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>`, "g"), "");
  }
  // Channel references <#C123|general> -> #general
  text = text.replace(/<#[A-Z0-9]+\|([^>]+)>/g, "#$1");
  // Links <https://...|label> -> label (https://...) and bare <https://...> -> https://...
  text = text.replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/g, "$2 ($1)");
  text = text.replace(/<(https?:\/\/[^>]+)>/g, "$1");
  // Slack entity unescaping
  text = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  return text.trim();
}

/** Bounded deduplication set for Slack `channel:ts` event keys (`app_mention` + `message.channels`). */
export class EventDeduper {
  private readonly seen = new Set<string>();

  constructor(private readonly limit = 500) {}

  /** Returns true if this key was already seen; otherwise records it and returns false. */
  isDuplicate(key: string): boolean {
    if (this.seen.has(key)) return true;
    this.seen.add(key);
    if (this.seen.size > this.limit) {
      const oldest = this.seen.values().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }
}
