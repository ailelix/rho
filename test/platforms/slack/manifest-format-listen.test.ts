import { describe, expect, test } from "bun:test";
import type { ApprovalView } from "../../../src/approval/view.ts";
import { approvalActionId, approvalBlocks, parseApprovalAction } from "../../../src/platforms/slack/approval.ts";
import { markdownToSlackMrkdwn } from "../../../src/platforms/slack/format.ts";
import {
  cleanSlackText,
  EventDeduper,
  parsePlaceId,
  placeKey,
  placeTitle,
  shouldHandleEvent,
} from "../../../src/platforms/slack/listen.ts";
import { slackManifest } from "../../../src/platforms/slack/manifest.ts";

describe("slackManifest", () => {
  test("includes Socket Mode, App Home messages, /rho, interactivity, scopes and events", () => {
    const m = slackManifest("rho");
    expect(m.settings.socket_mode_enabled).toBe(true);
    expect(m.settings.interactivity.is_enabled).toBe(true);
    expect(m.features.app_home.messages_tab_enabled).toBe(true);
    expect(m.features.slash_commands[0]!.command).toBe("/rho");
    expect(m.oauth_config.scopes.bot).toEqual(expect.arrayContaining([
      "chat:write", "im:history", "im:read", "im:write",
      "channels:read", "channels:history", "groups:read", "groups:history", "app_mentions:read",
      "files:read", "files:write", "reactions:write", "commands", "users:read",
    ]));
    expect(m.settings.event_subscriptions.bot_events).toEqual([
      "message.im", "app_mention", "message.channels", "message.groups",
    ]);
  });
});

describe("markdownToSlackMrkdwn", () => {
  test("converts headings, emphasis, links, lists, quotes, code and escapes", () => {
    const md = [
      "# Status",
      "",
      "Hello **bold** _italic_ ~~old~~ `x < y` [docs](https://a.com?x=1&y=2).",
      "",
      "```ts",
      "a < b && c > d",
      "```",
      "",
      "- one",
      "- two",
      "",
      "> line 1",
    ].join("\n");
    const out = markdownToSlackMrkdwn(md);
    expect(out).toContain("*Status*");
    expect(out).toContain("Hello *bold* _italic_ ~old~ `x &lt; y` <https://a.com?x=1&amp;y=2|docs>.");
    expect(out).toContain("```\na &lt; b &amp;&amp; c &gt; d\n```");
    expect(out).toContain("• one\n• two");
    expect(out).toContain("> line 1");
  });
});

describe("slack listen & approval helpers", () => {
  test("placeKey, parsePlaceId, placeTitle", () => {
    expect(placeKey("D1", true)).toBe("dm-D1");
    expect(placeKey("C1", false)).toBe("channel-C1");
    expect(placeKey("C1", false, "1700.1", "1700.2")).toBe("thread-C1/1700.1");
    expect(placeKey("C1", false, "1700.1", "1700.1")).toBe("channel-C1");

    expect(parsePlaceId("slack:dm-D1")).toEqual({ channelId: "D1" });
    expect(parsePlaceId("slack:channel-C1")).toEqual({ channelId: "C1" });
    expect(parsePlaceId("slack:thread-C1/1700.1")).toEqual({ channelId: "C1", threadTs: "1700.1" });

    expect(placeTitle(true, undefined, "D1", false)).toBe("DM");
    expect(placeTitle(false, "general", "C1", false)).toBe("#general");
    expect(placeTitle(false, "general", "C1", true)).toBe("thread in #general");
  });

  test("shouldHandleEvent, cleanSlackText, EventDeduper", () => {
    expect(shouldHandleEvent({ type: "message", user: "UOWNER", channel: "D1", channel_type: "im", ts: "1" }, "UOWNER", [], "UBOT")).toBe(true);
    expect(shouldHandleEvent({ type: "message", user: "UOWNER", channel: "C1", ts: "1" }, "UOWNER", [], "UBOT")).toBe(false);
    expect(shouldHandleEvent({ type: "message", user: "UOWNER", channel: "C1", ts: "1" }, "UOWNER", ["C1"], "UBOT")).toBe(true);
    expect(shouldHandleEvent({ type: "app_mention", user: "UOWNER", channel: "C1", ts: "1", text: "<@UBOT> hi" }, "UOWNER", [], "UBOT")).toBe(true);
    expect(shouldHandleEvent({ type: "message", user: "UOTHER", channel: "D1", channel_type: "im", ts: "1" }, "UOWNER", [], "UBOT")).toBe(false);
    expect(shouldHandleEvent({ type: "message", user: "UOWNER", bot_id: "B1", channel: "D1", channel_type: "im", ts: "1" }, "UOWNER", [], "UBOT")).toBe(false);
    expect(shouldHandleEvent({ type: "message", subtype: "message_changed", user: "UOWNER", channel: "D1", channel_type: "im", ts: "1" }, "UOWNER", [], "UBOT")).toBe(false);

    expect(cleanSlackText("<@UBOT> check <#C1|ops> &amp; <https://ex.com|site> &lt;ok&gt;", "UBOT"))
      .toBe("check #ops & site (https://ex.com) <ok>");

    const dedup = new EventDeduper(2);
    expect(dedup.isDuplicate("C1:1")).toBe(false);
    expect(dedup.isDuplicate("C1:1")).toBe(true);
    expect(dedup.isDuplicate("C1:2")).toBe(false);
    expect(dedup.isDuplicate("C1:3")).toBe(false);
    expect(dedup.isDuplicate("C1:1")).toBe(false); // evicted
  });

  test("approvalBlocks and parseApprovalAction", () => {
    const view: ApprovalView = {
      id: "ap-42",
      tool: "bash",
      detail: "rm -rf tmp",
      reasons: ["delete"],
      alwaysRules: ["Bash(rm*)"],
      choices: ["once", "deny"],
    };
    const { blocks } = approvalBlocks(view);
    expect(blocks).toHaveLength(2);
    expect(parseApprovalAction(approvalActionId("once"), "ap-42")).toEqual({ id: "ap-42", choice: "once" });
    expect(parseApprovalAction("other:once", "ap-42")).toBeNull();
    expect(parseApprovalAction(approvalActionId("once"), "")).toBeNull();
  });
});
