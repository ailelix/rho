import { describe, expect, test } from "bun:test";
import { placeKey, shouldHandle, stripBotMention, type IncomingMeta } from "../../../src/platforms/discord/listen.ts";
import { inboxName } from "../../../src/platforms/shared/inbox.ts";

const base: IncomingMeta = { authorId: "1", authorIsBot: false, isDM: false, channelId: "10", parentChannelId: null, mentionsBot: false };
const meta = (o: Partial<IncomingMeta>): IncomingMeta => ({ ...base, ...o });

describe("shouldHandle", () => {
  test("owner is answered in a DM, listed channel, thread under a listed channel, or on a mention", () => {
    expect(shouldHandle(meta({ isDM: true, channelId: "5" }), "1", [])).toBe(true);
    expect(shouldHandle(meta({}), "1", ["10"])).toBe(true);
    expect(shouldHandle(meta({ channelId: "20", parentChannelId: "10" }), "1", ["10"])).toBe(true);
    expect(shouldHandle(meta({ channelId: "99", mentionsBot: true }), "1", [])).toBe(true);
  });
  test("ignores unlisted channels without a mention, non-owners and bots", () => {
    expect(shouldHandle(meta({ channelId: "99" }), "1", ["10"])).toBe(false);
    expect(shouldHandle(meta({ authorId: "2", mentionsBot: true }), "1", ["10"])).toBe(false);
    expect(shouldHandle(meta({ authorIsBot: true }), "1", ["10"])).toBe(false);
  });
});

describe("placeKey", () => {
  test("dm, channel and thread keys", () => {
    expect(placeKey(meta({ isDM: true, channelId: "5" }))).toBe("discord:dm-5");
    expect(placeKey(meta({ channelId: "10" }))).toBe("discord:channel-10");
    expect(placeKey(meta({ channelId: "20", parentChannelId: "10" }))).toBe("discord:thread-20");
  });
});

test("stripBotMention", () => {
  expect(stripBotMention("<@42> 帮我看看日程", "42")).toBe("帮我看看日程");
  expect(stripBotMention("<@!42> hi <@42>", "42")).toBe("hi");
  expect(stripBotMention("<@43> hi", "42")).toBe("<@43> hi");
});

describe("inboxName", () => {
  test("keeps CJK, replaces slashes and control characters", () => {
    expect(inboxName(new Date(2026, 10, 19, 8, 5, 9), "报告.pdf")).toBe("20261119-080509-报告.pdf");
    expect(inboxName(new Date(2026, 10, 19, 8, 5, 9), "a/b\u0001c.txt")).toBe("20261119-080509-a_b_c.txt");
  });
});
