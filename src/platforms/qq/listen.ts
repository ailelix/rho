import type { QQBotInboundMessage, ReplyTarget } from "@tencent-connect/qqbot-nodejs";
import { shouldHandle } from "../shared/place-rules.ts";

export interface QqAccessConfig {
  ownerId?: string;
  groupOwnerIds: readonly string[];
  groups: readonly string[];
}

export interface QqScene {
  scope: "c2c" | "group";
  targetId: string;
  senderId: string;
  rawEventType: "C2C_MESSAGE_CREATE" | "GROUP_AT_MESSAGE_CREATE" | "GROUP_MESSAGE_CREATE";
  fromBot: boolean;
}

/** Builds a QQ place key without the `qq:` prefix. */
export function placeKey(scope: "c2c" | "group", targetId: string): string {
  return `${scope === "c2c" ? "dm" : "group"}-${targetId}`;
}

/** Parses a Router place ID (`qq:dm-<user_openid>` or `qq:group-<group_openid>`). */
export function parsePlaceId(id: string): ReplyTarget | undefined {
  for (const [prefix, scope] of [["qq:dm-", "c2c"], ["qq:group-", "group"]] as const) {
    if (id.startsWith(prefix) && id.length > prefix.length) return { scope, targetId: id.slice(prefix.length) };
  }
  return undefined;
}

export function placeTitle(scope: "c2c" | "group", targetId: string): string {
  return scope === "c2c" ? "DM" : `Group ${targetId}`;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Removes only rho's QQ mention marker; mentions of other users remain visible to the model. */
export function cleanQqText(raw: string, appId: string): string {
  if (!appId) return raw.trim();
  return raw.replace(new RegExp(`<@!?${escapeRegExp(appId)}>`, "g"), " ").trim();
}

/** Accept only the two non-guild scenes enabled by this adapter. */
export function qqMessageScene(msg: QQBotInboundMessage): QqScene | undefined {
  const senderId = msg.author?.id || msg.senderId;
  if (!senderId || !msg.messageId || !msg.replyTarget) return undefined;
  const rawAuthor = msg.raw?.author as unknown as { bot?: unknown } | undefined;
  const fromBot = msg.author?.isBot === true || msg.senderIsBot === true || rawAuthor?.bot === true;

  if (msg.kind === "c2c" && msg.rawEventType === "C2C_MESSAGE_CREATE") {
    if (msg.replyTarget.scope !== "c2c" || msg.replyTarget.targetId !== senderId) return undefined;
    return { scope: "c2c", targetId: senderId, senderId, rawEventType: msg.rawEventType, fromBot };
  }
  if (
    msg.kind === "group" &&
    (msg.rawEventType === "GROUP_AT_MESSAGE_CREATE" || msg.rawEventType === "GROUP_MESSAGE_CREATE") &&
    msg.groupOpenid
  ) {
    if (msg.replyTarget.scope !== "group" || msg.replyTarget.targetId !== msg.groupOpenid) return undefined;
    return {
      scope: "group",
      targetId: msg.groupOpenid,
      senderId,
      rawEventType: msg.rawEventType,
      fromBot,
    };
  }
  return undefined;
}

export function isQqOwner(scene: QqScene, cfg: QqAccessConfig): boolean {
  const owner = cfg.ownerId !== undefined && scene.senderId === cfg.ownerId;
  if (scene.scope === "c2c") return owner;
  // QQ OpenIDs are scoped by scene: a group member_openid is often not the C2C user_openid.
  return owner || cfg.groupOwnerIds.includes(scene.senderId);
}

/**
 * Owner-only routing. GROUP_AT is explicitly addressed; a full GROUP_MESSAGE needs a configured group or a
 * registered command. C2C accepts every owner message, including commands and attachment-only messages.
 */
export function shouldHandleMessage(msg: QQBotInboundMessage, cfg: QqAccessConfig, command: boolean): boolean {
  const scene = qqMessageScene(msg);
  if (!scene) return false;
  return shouldHandle({
    fromOwner: isQqOwner(scene, cfg),
    fromBot: scene.fromBot,
    direct: scene.scope === "c2c",
    addressed: scene.rawEventType === "GROUP_AT_MESSAGE_CREATE" || command,
    listed: scene.scope === "group" && cfg.groups.includes(scene.targetId),
  });
}

/** Duplicate gateway deliveries can share a message id; msgIdx disambiguates indexed messages when available. */
export function messageDedupeKey(msg: QQBotInboundMessage): string {
  return `${msg.messageId}:${msg.msgIdx ?? ""}`;
}

/** Small insertion-ordered dedupe set; old IDs and ignored-sender diagnostics cannot grow memory without bound. */
export class EventDeduper {
  private readonly seen = new Map<string, true>();

  constructor(private readonly capacity = 1000) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("QQ dedupe capacity must be positive");
  }

  isDuplicate(key: string): boolean {
    if (this.seen.has(key)) return true;
    this.seen.set(key, true);
    if (this.seen.size > this.capacity) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) this.seen.delete(oldest);
    }
    return false;
  }
}

/**
 * QQ attachment URLs are signed downloads, so no credential is attached. Keep the request on HTTPS QQ hosts and
 * reject redirects rather than allowing an attachment to turn fetch into an SSRF primitive.
 */
export function isQqAttachmentUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return ["qq.com", "qq.com.cn", "qpic.cn", "gtimg.cn"].some((domain) => host === domain || host.endsWith(`.${domain}`));
}
