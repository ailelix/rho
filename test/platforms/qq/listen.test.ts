import { describe, expect, test } from "bun:test";
import type { QQBotInboundMessage } from "@tencent-connect/qqbot-nodejs";
import {
  cleanQqText,
  EventDeduper,
  isQqAttachmentUrl,
  isQqOwner,
  messageDedupeKey,
  parsePlaceId,
  placeKey,
  placeTitle,
  qqMessageScene,
  shouldHandleMessage,
} from "../../../src/platforms/qq/listen.ts";

const access = { ownerId: "C2C-OWNER", groupOwnerIds: ["GROUP-OWNER"], groups: ["LISTED"] };

function c2c(senderId = "C2C-OWNER", id = "m1"): QQBotInboundMessage {
  return {
    rawEventType: "C2C_MESSAGE_CREATE",
    kind: "c2c",
    senderId,
    author: { id: senderId },
    content: "hello",
    messageId: id,
    timestamp: "2026-01-01T00:00:00Z",
    replyTarget: { scope: "c2c", targetId: senderId, msgId: id },
    raw: { id, content: "hello", timestamp: "", author: { user_openid: senderId } },
  };
}

function group(options: {
  senderId?: string;
  groupId?: string;
  event?: "GROUP_AT_MESSAGE_CREATE" | "GROUP_MESSAGE_CREATE";
  text?: string;
  bot?: boolean;
  id?: string;
} = {}): QQBotInboundMessage {
  const senderId = options.senderId ?? "GROUP-OWNER";
  const groupId = options.groupId ?? "UNLISTED";
  const id = options.id ?? "gm1";
  const event = options.event ?? "GROUP_AT_MESSAGE_CREATE";
  return {
    rawEventType: event,
    kind: "group",
    senderId,
    author: { id: senderId, isBot: options.bot },
    content: options.text ?? "<@!APP1> hello",
    messageId: id,
    timestamp: "2026-01-01T00:00:00Z",
    groupOpenid: groupId,
    replyTarget: { scope: "group", targetId: groupId, msgId: id },
    raw: {
      id,
      content: options.text ?? "hello",
      timestamp: "",
      group_openid: groupId,
      author: { member_openid: senderId, bot: options.bot },
    },
  };
}

describe("QQ listen helpers", () => {
  test("place IDs preserve non-empty opaque OpenIDs and reject missing or foreign places", () => {
    expect(placeKey("c2c", "user/open:١")).toBe("dm-user/open:١");
    expect(placeKey("group", "group.id")).toBe("group-group.id");
    expect(parsePlaceId("qq:dm-user/open:١")).toEqual({ scope: "c2c", targetId: "user/open:١" });
    expect(parsePlaceId("qq:group-group.id")).toEqual({ scope: "group", targetId: "group.id" });
    expect(parsePlaceId("qq:dm-")).toBeUndefined();
    expect(parsePlaceId("qq:channel-x")).toBeUndefined();
    expect(parsePlaceId("telegram:dm-x")).toBeUndefined();
    expect(placeTitle("c2c", "x")).toBe("DM");
    expect(placeTitle("group", "g")).toBe("Group g");
  });

  test("only rho's mention marker is stripped and commands become clean", () => {
    expect(cleanQqText("  <@!APP1> /status  ", "APP1")).toBe("/status");
    expect(cleanQqText("<@APP1> ask <@!SOMEONE-ELSE>", "APP1")).toBe("ask <@!SOMEONE-ELSE>");
    expect(cleanQqText("<@!APP12> no", "APP1")).toBe("<@!APP12> no");
  });

  test("C2C accepts only its owner while group identity independently accepts groupOwnerIds", () => {
    expect(shouldHandleMessage(c2c(), access, false)).toBe(true);
    expect(shouldHandleMessage(c2c("GROUP-OWNER"), access, false)).toBe(false);
    expect(shouldHandleMessage(group(), access, false)).toBe(true);
    expect(shouldHandleMessage(group({ senderId: "C2C-OWNER" }), access, false)).toBe(true);
    expect(shouldHandleMessage(group({ senderId: "STRANGER" }), access, true)).toBe(false);
    const scene = qqMessageScene(group())!;
    expect(isQqOwner(scene, access)).toBe(true);
  });

  test("GROUP_AT is addressed; full GROUP_MESSAGE needs a listed group or a command", () => {
    expect(shouldHandleMessage(group(), access, false)).toBe(true);
    expect(shouldHandleMessage(group({ event: "GROUP_MESSAGE_CREATE" }), access, false)).toBe(false);
    expect(shouldHandleMessage(group({ event: "GROUP_MESSAGE_CREATE", groupId: "LISTED" }), access, false)).toBe(true);
    expect(shouldHandleMessage(group({ event: "GROUP_MESSAGE_CREATE", text: "/status" }), access, true)).toBe(true);
    expect(shouldHandleMessage(group({ event: "GROUP_MESSAGE_CREATE", text: "/unknown" }), access, false)).toBe(false);
  });

  test("bots, guilds and inconsistent reply targets fail closed", () => {
    expect(shouldHandleMessage(group({ bot: true }), access, false)).toBe(false);
    const guild = { ...c2c(), kind: "guild", rawEventType: "AT_MESSAGE_CREATE" } as QQBotInboundMessage;
    expect(qqMessageScene(guild)).toBeUndefined();
    const mismatched = { ...c2c(), replyTarget: { scope: "c2c" as const, targetId: "SOMEONE-ELSE", msgId: "m1" } };
    expect(qqMessageScene(mismatched)).toBeUndefined();
  });

  test("dedupe combines message ID and msgIdx and remains bounded", () => {
    expect(messageDedupeKey({ ...c2c(), msgIdx: "7" })).toBe("m1:7");
    expect(messageDedupeKey(c2c())).toBe("m1:");
    const dedup = new EventDeduper(2);
    expect(dedup.isDuplicate("a")).toBe(false);
    expect(dedup.isDuplicate("a")).toBe(true);
    expect(dedup.isDuplicate("b")).toBe(false);
    expect(dedup.isDuplicate("c")).toBe(false);
    expect(dedup.isDuplicate("a")).toBe(false);
  });

  test("attachment fetching admits only HTTPS QQ-owned hosts, not suffix tricks or credentials", () => {
    expect(isQqAttachmentUrl("https://multimedia.nt.qq.com.cn/download?file=x")).toBe(true);
    expect(isQqAttachmentUrl("https://grouptalk.c2c.qq.com/file")).toBe(true);
    expect(isQqAttachmentUrl("https://cdn.qpic.cn/file")).toBe(true);
    expect(isQqAttachmentUrl("http://multimedia.nt.qq.com.cn/file")).toBe(false);
    expect(isQqAttachmentUrl("https://qq.com.evil.example/file")).toBe(false);
    expect(isQqAttachmentUrl("https://evil.example/?next=qq.com")).toBe(false);
    expect(isQqAttachmentUrl("https://user:pass@qq.com/file")).toBe(false);
    expect(isQqAttachmentUrl("not a URL")).toBe(false);
  });
});
