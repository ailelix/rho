import { test, expect } from "bun:test";
import { replyFromMessages, renderReply } from "../../src/gateway/reply.ts";

const asst = (content: unknown, extra: object = {}) => ({ role: "assistant", content, ...extra });

test("joins the text parts of the last assistant message", () => {
  const r = replyFromMessages([
    asst([{ type: "text", text: "old" }]),
    { role: "user", content: "hi" },
    asst([{ type: "text", text: "Hello" }, { type: "toolCall", name: "x" }, { type: "text", text: "world" }]),
  ]);
  expect(r).toEqual({ kind: "text", text: "Hello\nworld" });
});

test("error stop reason gives an error reply", () => {
  expect(replyFromMessages([asst([], { stopReason: "error", errorMessage: "boom" })]))
    .toEqual({ kind: "error", message: "boom" });
});

test("aborted stop reason gives aborted", () => {
  expect(replyFromMessages([asst([{ type: "text", text: "part" }], { stopReason: "aborted" })]))
    .toEqual({ kind: "aborted" });
});

test("whitespace only or no assistant message gives empty", () => {
  expect(replyFromMessages([asst([{ type: "text", text: "  \n " }])])).toEqual({ kind: "empty" });
  expect(replyFromMessages([{ role: "user", content: "hi" }])).toEqual({ kind: "empty" });
  expect(replyFromMessages([])).toEqual({ kind: "empty" });
});

test("renderReply uses the fixed notices", () => {
  expect(renderReply({ kind: "error", message: "boom" })).toBe("⚠️ Something went wrong: boom");
  expect(renderReply({ kind: "aborted" })).toBe("Stopped.");
  expect(renderReply({ kind: "empty" })).toBe("Done (no text reply).");
  expect(renderReply({ kind: "text", text: "hi" })).toBe("hi");
});

test("renderReply appends the limit note on its own line", () => {
  expect(renderReply({ kind: "text", text: "partial" }, "⏹️ Stopped: reached 200 turns."))
    .toBe("partial\n\n⏹️ Stopped: reached 200 turns.");
});
