import { describe, expect, test } from "bun:test";
import type { ApprovalView } from "../../../src/approval/view.ts";
import type { CatalogProvider } from "../../../src/models/catalog.ts";
import { approvalCallbackData, approvalKeyboard, parseApprovalCallback } from "../../../src/platforms/telegram/approval.ts";
import { parsePickerCallback, pickerCallbackData, pickerView } from "../../../src/platforms/telegram/picker.ts";

describe("telegram approval keyboard", () => {
  const view: ApprovalView = {
    id: "12345678-1234-1234-1234-1234567890ab",
    tool: "bash",
    detail: "rm -rf build",
    reasons: ["delete"],
    alwaysRules: ["Bash(rm*)"],
    choices: ["once", "session", "always", "deny"],
  };

  test("builds inline keyboard with valid <= 64-byte callback_data and parses back", () => {
    const kb = approvalKeyboard(view);
    const flat = kb.inline_keyboard.flat();
    expect(flat).toHaveLength(4);
    for (const b of flat) {
      expect(Buffer.byteLength(b.callback_data, "utf8")).toBeLessThanOrEqual(64);
    }
    expect(parseApprovalCallback(approvalCallbackData(view.id, "session"))).toEqual({ id: view.id, choice: "session" });
    expect(parseApprovalCallback("ap:abc:bogus")).toBeNull();
    expect(parseApprovalCallback("other:abc:once")).toBeNull();
  });
});

describe("telegram model picker", () => {
  const providers: CatalogProvider[] = [
    {
      id: "openai",
      name: "OpenAI",
      custom: false,
      models: Array.from({ length: 10 }, (_, i) => ({ id: `gpt-${i}`, ref: `openai/gpt-${i}`, vision: i === 0 })),
    },
    { id: "anthropic", name: "Anthropic", custom: false, models: [{ id: "claude", ref: "anthropic/claude" }] },
  ];

  test("provider screen lists providers, model screen pages 8 models per page", () => {
    const pView = pickerView("abc1", { current: "openai/gpt-0", providers, provider: 0, page: 0, screen: "providers" });
    expect(pView.html).toContain("openai/gpt-0");
    expect(pView.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toContain("mp:abc1:prov:0");
    expect(pView.reply_markup.inline_keyboard.flat().map((b) => b.callback_data)).toContain("mp:abc1:prov:1");

    const mPage0 = pickerView("abc1", { current: "openai/gpt-0", providers, provider: 0, page: 0, screen: "models" });
    expect(mPage0.html).toContain("page 1/2");
    const mBtns0 = mPage0.reply_markup.inline_keyboard.flat();
    expect(mBtns0.filter((b) => b.callback_data.startsWith("mp:abc1:model:"))).toHaveLength(8);
    expect(mBtns0.some((b) => b.callback_data === "mp:abc1:next:")).toBe(true);
    expect(mBtns0.some((b) => b.callback_data === "mp:abc1:prev:")).toBe(false);

    const mPage1 = pickerView("abc1", { current: "openai/gpt-0", providers, provider: 0, page: 1, screen: "models" });
    const mBtns1 = mPage1.reply_markup.inline_keyboard.flat();
    expect(mBtns1.filter((b) => b.callback_data.startsWith("mp:abc1:model:"))).toHaveLength(2);
    expect(mBtns1.some((b) => b.callback_data === "mp:abc1:prev:")).toBe(true);
    expect(mBtns1.some((b) => b.callback_data === "mp:abc1:next:")).toBe(false);

    expect(parsePickerCallback(pickerCallbackData("abc1", "model", "9"))).toEqual({ id: "abc1", action: "model", arg: "9" });
    expect(parsePickerCallback("mp:abc1:bogus:0")).toBeUndefined();
  });
});
