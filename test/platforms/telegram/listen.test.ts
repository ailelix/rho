import { describe, expect, test } from "bun:test";
import type { TgMessage } from "../../../src/platforms/telegram/api.ts";
import {
  cleanMessageText,
  filterCommandsForMenu,
  parsePlaceId,
  placeKey,
  placeTitle,
  shouldHandleMessage,
} from "../../../src/platforms/telegram/listen.ts";

const msg = (over: Partial<TgMessage> = {}): TgMessage => ({
  message_id: 1,
  from: { id: 100, is_bot: false, username: "owner" },
  chat: { id: -200, type: "supergroup", title: "Team" },
  text: "hi",
  ...over,
});

describe("telegram listen helpers", () => {
  test("placeKey, parsePlaceId and placeTitle cover DM, group and forum topic", () => {
    expect(placeKey({ id: 100, type: "private" })).toBe("dm-100");
    expect(placeKey({ id: -200, type: "supergroup" })).toBe("group--200");
    expect(placeKey({ id: -200, type: "supergroup" }, 42, true)).toBe("topic--200/42");

    expect(parsePlaceId("telegram:dm-100")).toEqual({ chatId: "100" });
    expect(parsePlaceId("telegram:group--200")).toEqual({ chatId: "-200" });
    expect(parsePlaceId("telegram:topic--200/42")).toEqual({ chatId: "-200", threadId: 42 });
    expect(parsePlaceId("discord:dm-100")).toBeUndefined();

    expect(placeTitle({ id: 100, type: "private" })).toBe("DM");
    expect(placeTitle({ id: -200, type: "supergroup", title: "Team" })).toBe("Team");
    expect(placeTitle({ id: -200, type: "supergroup", title: "Team" }, 42, "Deploy")).toBe("Team › Deploy");
    expect(placeTitle({ id: -200, type: "supergroup", title: "Team" }, 42)).toBe("Team › topic 42");
  });

  test("shouldHandleMessage follows owner, DM, mention, reply, command and listed group rules", () => {
    // DM from owner
    expect(shouldHandleMessage(msg({ chat: { id: 100, type: "private" } }), "100", [], 999, "rho_bot")).toBe(true);
    // Unlisted group without mention
    expect(shouldHandleMessage(msg(), "100", [], 999, "rho_bot")).toBe(false);
    // Listed group (and topic under listed group)
    expect(shouldHandleMessage(msg({ message_thread_id: 7, is_topic_message: true }), "100", ["-200"], 999, "rho_bot")).toBe(true);
    // Mention by @username entity
    expect(shouldHandleMessage(msg({ text: "@rho_bot hi", entities: [{ type: "mention", offset: 0, length: 8 }] }), "100", [], 999, "rho_bot")).toBe(true);
    // Reply to bot
    expect(shouldHandleMessage(msg({ reply_to_message: msg({ from: { id: 999, is_bot: true } }) }), "100", [], 999, "rho_bot")).toBe(true);
    // Bot command in group
    expect(shouldHandleMessage(msg({ text: "/status@rho_bot", entities: [{ type: "bot_command", offset: 0, length: 15 }] }), "100", [], 999, "rho_bot")).toBe(true);
    // Non-owner or bot ignored
    expect(shouldHandleMessage(msg({ from: { id: 101, is_bot: false }, chat: { id: 101, type: "private" } }), "100", [], 999, "rho_bot")).toBe(false);
    expect(shouldHandleMessage(msg({ from: { id: 100, is_bot: true }, chat: { id: 100, type: "private" } }), "100", [], 999, "rho_bot")).toBe(false);
  });

  test("cleanMessageText strips bot mention and normalizes /cmd@bot", () => {
    expect(cleanMessageText("/new@rho_bot", "rho_bot")).toBe("/new");
    expect(cleanMessageText("/model@RHO_BOT openai/gpt-5", "rho_bot")).toBe("/model openai/gpt-5");
    expect(cleanMessageText("@rho_bot check logs", "rho_bot")).toBe("check logs");
    expect(cleanMessageText("hey  @rho_bot  look:\n```ts\n  const a = 1;\n\n  const b = 2;\n```", "rho_bot"))
      .toBe("hey look:\n```ts\n  const a = 1;\n\n  const b = 2;\n```");
    expect(cleanMessageText("line1\n  line2   spaced\n\nline3", "rho_bot"))
      .toBe("line1\n  line2   spaced\n\nline3");
  });

  test("filterCommandsForMenu filters invalid names and truncates descriptions to 256 chars", () => {
    const { valid, skipped } = filterCommandsForMenu([
      { name: "new", aliases: ["n", "bad-name"], usage: "", description: "Start fresh", run: async () => "" },
      { name: "long", aliases: [], usage: "", description: "x".repeat(300), run: async () => "" },
    ]);
    expect(valid.map((c) => c.command)).toEqual(["new", "n", "long"]);
    expect(valid[2]!.description.length).toBe(256);
    expect(skipped).toEqual(["bad-name"]);
  });
});
