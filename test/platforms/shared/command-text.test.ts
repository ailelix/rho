import { describe, expect, test } from "bun:test";
import { normalizeCommand } from "../../../src/platforms/shared/command-text.ts";

describe("normalizeCommand", () => {
  test("Matrix: rewrites ! prefix to / and preserves /", () => {
    expect(normalizeCommand("!new", { prefixes: ["!", "/"] })).toBe("/new");
    expect(normalizeCommand("!session list", { prefixes: ["!", "/"] })).toBe("/session list");
    expect(normalizeCommand("/status", { prefixes: ["!", "/"] })).toBe("/status");
    expect(normalizeCommand("! hello", { prefixes: ["!", "/"] })).toBe("! hello");
    expect(normalizeCommand("hello world", { prefixes: ["!", "/"] })).toBe("hello world");
  });

  test("Telegram: strips @botName from commands (case-insensitive) and leaves other bots untouched", () => {
    expect(normalizeCommand("/new@rho_bot", { prefixes: ["/"], botName: "rho_bot" })).toBe("/new");
    expect(normalizeCommand("/model@Rho_Bot openai/gpt-5", { prefixes: ["/"], botName: "rho_bot" })).toBe("/model openai/gpt-5");
    expect(normalizeCommand("/new@other_bot", { prefixes: ["/"], botName: "rho_bot" })).toBe("/new@other_bot");
  });

  test("Slack /rho payload: prepends / to bare text and maps empty text to /help", () => {
    expect(normalizeCommand("new", { prefixes: ["/"], bare: true })).toBe("/new");
    expect(normalizeCommand("session load ab12", { prefixes: ["/"], bare: true })).toBe("/session load ab12");
    expect(normalizeCommand("", { prefixes: ["/"], bare: true })).toBe("/help");
    expect(normalizeCommand("   ", { prefixes: ["/"], bare: true })).toBe("/help");
    expect(normalizeCommand("/status", { prefixes: ["/"], bare: true })).toBe("/status");
  });
});
