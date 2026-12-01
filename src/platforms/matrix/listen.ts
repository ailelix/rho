import { normalizeCommand } from "../shared/command-text.ts";
import { shouldHandle } from "../shared/place-rules.ts";
import type { MatrixEvent } from "./api.ts";

export interface MatrixTarget {
  roomId: string;
  threadRootId?: string;
}

/** Builds a Matrix place key without the `matrix:` prefix. */
export function placeKey(roomId: string, isDm: boolean, threadRootId?: string): string {
  if (threadRootId) return `thread-${roomId}/${threadRootId}`;
  return isDm ? `dm-${roomId}` : `room-${roomId}`;
}

/** Parses a Router place ID (`matrix:dm-<roomId>`, `matrix:room-<roomId>`, `matrix:thread-<roomId>/<rootEventId>`). */
export function parsePlaceId(placeId: string): MatrixTarget | undefined {
  if (!placeId.startsWith("matrix:")) return undefined;
  const rest = placeId.slice("matrix:".length);
  if (rest.startsWith("thread-")) {
    const body = rest.slice("thread-".length);
    const slash = body.indexOf("/");
    if (slash <= 0 || slash === body.length - 1) return undefined;
    return { roomId: body.slice(0, slash), threadRootId: body.slice(slash + 1) };
  }
  if (rest.startsWith("dm-")) {
    const roomId = rest.slice("dm-".length);
    return roomId ? { roomId } : undefined;
  }
  if (rest.startsWith("room-")) {
    const roomId = rest.slice("room-".length);
    return roomId ? { roomId } : undefined;
  }
  return undefined;
}

export function placeTitle(isDm: boolean, roomName: string | undefined, roomId: string, isThread: boolean): string {
  const base = isDm ? "DM" : (roomName || roomId);
  return isThread ? `thread in ${base}` : base;
}

/** Strips Matrix's reply fallback quote block (`> <@user:server> …\n> …\n\n`). */
export function stripReplyFallback(body: string): string {
  if (!body.startsWith("> ")) return body;
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.startsWith("> ")) i++;
  if (i === 0) return body;
  // Require a blank separator line after the fallback block (or end of message).
  if (i < lines.length && lines[i] === "") i++;
  return lines.slice(i).join("\n");
}

export function isEditEvent(ev: MatrixEvent): boolean {
  const rel = ev.content["m.relates_to"] as { rel_type?: string } | undefined;
  return rel?.rel_type === "m.replace";
}

export function threadRootOf(ev: MatrixEvent): string | undefined {
  const rel = ev.content["m.relates_to"] as { rel_type?: string; event_id?: string } | undefined;
  if (rel?.rel_type === "m.thread" && typeof rel.event_id === "string") return rel.event_id;
  return undefined;
}

export function replyToEventIdOf(ev: MatrixEvent): string | undefined {
  const rel = ev.content["m.relates_to"] as { "m.in_reply_to"?: { event_id?: string } } | undefined;
  const id = rel?.["m.in_reply_to"]?.event_id;
  return typeof id === "string" ? id : undefined;
}

export function isBotMentioned(ev: MatrixEvent, botUserId: string, botDisplayName?: string): boolean {
  const mentions = ev.content["m.mentions"] as { user_ids?: unknown } | undefined;
  if (Array.isArray(mentions?.user_ids) && mentions.user_ids.includes(botUserId)) return true;
  const body = stripReplyFallback(typeof ev.content.body === "string" ? ev.content.body : "");
  if (botUserId && body.includes(botUserId)) return true;
  if (botDisplayName && botDisplayName.length >= 2) {
    const escaped = botDisplayName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[\\s@])${escaped}(?=$|[\\s:,!?])`, "i").test(body)) return true;
  }
  return false;
}

export function shouldHandleMessage(o: {
  ev: MatrixEvent;
  ownerId: string;
  botUserId: string;
  botDisplayName?: string;
  roomId: string;
  isDm: boolean;
  listedRooms: ReadonlySet<string>;
}): boolean {
  if (o.ev.type !== "m.room.message") return false;
  if (!o.ev.sender || o.ev.sender === o.botUserId) return false;
  if (isEditEvent(o.ev)) return false;
  return shouldHandle({
    fromOwner: o.ev.sender === o.ownerId,
    fromBot: false,
    direct: o.isDm,
    addressed: !o.isDm && isBotMentioned(o.ev, o.botUserId, o.botDisplayName),
    listed: o.listedRooms.has(o.roomId),
  });
}

/** Strips reply fallback and normalizes `!cmd` / `/cmd` to `/cmd`. */
export function cleanMatrixText(body: string): string {
  const stripped = stripReplyFallback(body).trim();
  return normalizeCommand(stripped, { prefixes: ["!", "/"] });
}
