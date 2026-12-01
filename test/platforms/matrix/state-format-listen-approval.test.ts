import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ApprovalView } from "../../../src/approval/view.ts";
import { choiceForReaction, matrixApprovalText, offeredReactions } from "../../../src/platforms/matrix/approval.ts";
import { markdownToMatrixHtml } from "../../../src/platforms/matrix/format.ts";
import {
  cleanMatrixText,
  parsePlaceId,
  placeKey,
  placeTitle,
  shouldHandleMessage,
  stripReplyFallback,
} from "../../../src/platforms/matrix/listen.ts";
import { matrixStatePath, readMatrixState, writeMatrixState } from "../../../src/platforms/matrix/state.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-mx-state-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("matrix state", () => {
  test("reads empty when absent and writes atomically with mode 0600", () => {
    expect(readMatrixState(dir)).toEqual({});
    writeMatrixState(dir, { userId: "@rho:ex", deviceId: "DEV1", nextBatch: "s1", dmRoomId: "!dm:ex" });
    expect(readMatrixState(dir)).toEqual({ userId: "@rho:ex", deviceId: "DEV1", nextBatch: "s1", dmRoomId: "!dm:ex" });
    expect(statSync(matrixStatePath(dir)).mode & 0o777).toBe(0o600);
  });
});

describe("markdownToMatrixHtml", () => {
  test("renders headings, strong, em, del, code, pre, links, lists and blockquotes", () => {
    const md = [
      "### Report",
      "",
      "Check **bold**, *em*, ~~old~~, `a < b`, [link](https://ex.org?a=1&b=2).",
      "",
      "```python",
      "if x < 1: pass",
      "```",
      "",
      "- one",
      "- two",
      "",
      "1. first",
      "2. second",
      "",
      "> quote",
    ].join("\n");
    const html = markdownToMatrixHtml(md);
    expect(html).toContain("<h3>Report</h3>");
    expect(html).toContain('<strong>bold</strong>');
    expect(html).toContain('<em>em</em>');
    expect(html).toContain('<del>old</del>');
    expect(html).toContain('<code>a &lt; b</code>');
    expect(html).toContain('<a href="https://ex.org?a=1&amp;b=2">link</a>');
    expect(html).toContain('<pre><code class="language-python">if x &lt; 1: pass</code></pre>');
    expect(html).toContain("<ul><li>one</li><li>two</li></ul>");
    expect(html).toContain("<ol><li>first</li><li>second</li></ol>");
    expect(html).toContain("<blockquote><p>quote</p></blockquote>");
  });
});

describe("matrix listen & approval helpers", () => {
  test("placeKey, parsePlaceId, placeTitle", () => {
    expect(placeKey("!dm:ex", true)).toBe("dm-!dm:ex");
    expect(placeKey("!r:ex", false)).toBe("room-!r:ex");
    expect(placeKey("!r:ex", false, "$root1")).toBe("thread-!r:ex/$root1");

    expect(parsePlaceId("matrix:dm-!dm:ex")).toEqual({ roomId: "!dm:ex" });
    expect(parsePlaceId("matrix:room-!r:ex")).toEqual({ roomId: "!r:ex" });
    expect(parsePlaceId("matrix:thread-!r:ex/$root1")).toEqual({ roomId: "!r:ex", threadRootId: "$root1" });
    expect(parsePlaceId("slack:dm-1")).toBeUndefined();

    expect(placeTitle(true, "ignored", "!dm:ex", false)).toBe("DM");
    expect(placeTitle(false, "Ops", "!r:ex", false)).toBe("Ops");
    expect(placeTitle(false, "Ops", "!r:ex", true)).toBe("thread in Ops");
  });

  test("stripReplyFallback and cleanMatrixText normalize ! and / commands", () => {
    expect(stripReplyFallback("> <@rho:ex> hi\n> line 2\n\n!new")).toBe("!new");
    expect(cleanMatrixText("> <@rho:ex> old\n\n!session list")).toBe("/session list");
    expect(cleanMatrixText("/status")).toBe("/status");
    expect(cleanMatrixText("plain text")).toBe("plain text");
  });

  test("shouldHandleMessage enforces owner, DM, mention, listed room, and ignores edits", () => {
    const base = { ownerId: "@you:ex", botUserId: "@rho:ex", botDisplayName: "rho", roomId: "!r:ex", isDm: false, listedRooms: new Set<string>() };
    expect(shouldHandleMessage({ ...base, isDm: true, ev: { type: "m.room.message", sender: "@you:ex", content: { msgtype: "m.text", body: "hi" } } })).toBe(true);
    expect(shouldHandleMessage({ ...base, ev: { type: "m.room.message", sender: "@you:ex", content: { msgtype: "m.text", body: "hi" } } })).toBe(false);
    expect(shouldHandleMessage({ ...base, listedRooms: new Set(["!r:ex"]), ev: { type: "m.room.message", sender: "@you:ex", content: { msgtype: "m.text", body: "hi" } } })).toBe(true);
    expect(shouldHandleMessage({ ...base, ev: { type: "m.room.message", sender: "@you:ex", content: { msgtype: "m.text", body: "hi", "m.mentions": { user_ids: ["@rho:ex"] } } } })).toBe(true);
    expect(shouldHandleMessage({ ...base, ev: { type: "m.room.message", sender: "@you:ex", content: { msgtype: "m.text", body: "rho: check" } } })).toBe(true);
    expect(shouldHandleMessage({ ...base, isDm: true, ev: { type: "m.room.message", sender: "@stranger:ex", content: { msgtype: "m.text", body: "hi" } } })).toBe(false);
    expect(shouldHandleMessage({ ...base, isDm: true, ev: { type: "m.room.message", sender: "@you:ex", content: { msgtype: "m.text", body: "* edited", "m.relates_to": { rel_type: "m.replace", event_id: "$1" } } } })).toBe(false);
  });

  test("reaction approval maps emojis with or without variation selectors", () => {
    expect(choiceForReaction("✅")).toBe("once");
    expect(choiceForReaction("🔁")).toBe("session");
    expect(choiceForReaction("♾️")).toBe("always");
    expect(choiceForReaction("♾")).toBe("always");
    expect(choiceForReaction("❌")).toBe("deny");
    expect(choiceForReaction("👍")).toBeUndefined();

    const view: ApprovalView = {
      id: "ap1",
      tool: "bash",
      detail: "ls",
      reasons: ["test"],
      alwaysRules: ["Bash(ls)"],
      choices: ["once", "deny"],
    };
    expect(offeredReactions(view)).toEqual(["✅", "❌"]);
    const txt = matrixApprovalText(view);
    expect(txt).toContain("React ✅ once · ❌ deny");
    expect(txt).not.toContain("🔁");
  });
});
