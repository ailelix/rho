import { describe, expect, test } from "bun:test";
import { placeLabel } from "../../web/src/lib/place-label.ts";

describe("placeLabel", () => {
  test("prefixes the platform of a chat place", () => {
    expect(placeLabel("discord:dm-123", "DM")).toBe("Discord DM");
    expect(placeLabel("discord:channel-9", "#general")).toBe("Discord #general");
    expect(placeLabel("telegram:42", "DM")).toBe("Telegram DM");
    expect(placeLabel("slack:D1", "DM")).toBe("Slack DM");
    expect(placeLabel("matrix:!r:x.org", "DM")).toBe("Matrix DM");
    expect(placeLabel("qq:dm-user-openid", "DM")).toBe("QQ DM");
    expect(placeLabel("qq:group-openid", "Project group")).toBe("QQ Project group");
    expect(placeLabel("tui:local", "terminal")).toBe("TUI terminal");
    expect(placeLabel("a2a:peer", "peer")).toBe("A2A peer");
    expect(placeLabel("cron:job", "job")).toBe("Cron job");
  });

  test("leaves the WebUI, detached and unknown places alone", () => {
    expect(placeLabel("web:main", "WebUI")).toBe("WebUI");
    expect(placeLabel(null, "DM")).toBe("DM");
    expect(placeLabel("weird:x", "DM")).toBe("DM");
  });
});
