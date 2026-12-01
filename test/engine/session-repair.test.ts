import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { INTERRUPTED_TOOL_RESULT, repairDanglingToolCalls } from "../../src/engine/session-repair.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-repair-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function createSession(): { sm: SessionManager; file: string } {
  const sm = SessionManager.create(dir, dir);
  const file = sm.getSessionFile()!;
  sm.appendMessage({ role: "user", content: "do work", timestamp: 1 });
  return { sm, file };
}

function assistantWithCalls(calls: { id: string; name: string }[]) {
  return {
    role: "assistant" as const,
    content: calls.map((c) => ({ type: "toolCall" as const, id: c.id, name: c.name, arguments: {} })),
    api: "anthropic-messages" as const,
    provider: "anthropic",
    model: "claude",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "toolUse" as const,
    timestamp: 2,
  };
}

describe("repairDanglingToolCalls", () => {
  test("repairs a single unanswered tool call and appends synthetic error toolResult", () => {
    const { sm, file } = createSession();
    sm.appendMessage(assistantWithCalls([{ id: "call-1", name: "bash" }]));

    expect(repairDanglingToolCalls(file)).toBe(1);

    const ctx = SessionManager.open(file).buildSessionContext();
    const results = ctx.messages.filter((m) => m.role === "toolResult");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "bash",
      isError: true,
      content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT }],
    });
    // Running again is a no-op.
    expect(repairDanglingToolCalls(file)).toBe(0);
  });

  test("repairs only unanswered calls in a parallel tool-call turn", () => {
    const { sm, file } = createSession();
    sm.appendMessage(assistantWithCalls([
      { id: "call-1", name: "read" },
      { id: "call-2", name: "bash" },
      { id: "call-3", name: "edit" },
    ]));
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      timestamp: 3,
    });

    expect(repairDanglingToolCalls(file)).toBe(2);

    const ctx = SessionManager.open(file).buildSessionContext();
    const ids = ctx.messages
      .filter((m) => m.role === "toolResult")
      .map((m) => (m as { toolCallId: string; isError: boolean }).toolCallId);
    expect(ids).toEqual(["call-1", "call-2", "call-3"]);
    const repaired = ctx.messages.filter((m) => m.role === "toolResult" && (m as { isError: boolean }).isError);
    expect(repaired).toHaveLength(2);
  });

  test("returns 0 when all tool calls are already answered", () => {
    const { sm, file } = createSession();
    sm.appendMessage(assistantWithCalls([{ id: "call-1", name: "read" }]));
    sm.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      content: [{ type: "text", text: "done" }],
      isError: false,
      timestamp: 3,
    });

    expect(repairDanglingToolCalls(file)).toBe(0);
  });

  test("returns 0 for missing or non-JSONL files without throwing", () => {
    expect(repairDanglingToolCalls(join(dir, "missing.jsonl"))).toBe(0);
    const bad = join(dir, "bad.jsonl");
    writeFileSync(bad, "not valid json\n");
    expect(repairDanglingToolCalls(bad)).toBe(0);
  });
});
