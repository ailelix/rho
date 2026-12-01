import { existsSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";

export const INTERRUPTED_TOOL_RESULT =
  "This tool call was interrupted when rho restarted. Its effect is unknown; check the current state before retrying.";

/**
 * Inspects a pi session JSONL file for assistant `toolCall` blocks that have no matching `toolResult`
 * on the active branch (which happens when rho is stopped or crashes mid-tool-call) and appends synthetic
 * error tool results so the model provider accepts the transcript on resume.
 * Returns the number of dangling tool calls repaired.
 */
export function repairDanglingToolCalls(file: string): number {
  if (!existsSync(file)) return 0;
  let sm: SessionManager;
  try {
    sm = SessionManager.open(file);
  } catch {
    return 0;
  }
  const { messages } = sm.buildSessionContext();
  const pending = new Map<string, string>();
  for (const m of messages) {
    if (m.role === "assistant" && Array.isArray(m.content)) {
      for (const block of m.content) {
        if (
          typeof block === "object" &&
          block !== null &&
          block.type === "toolCall" &&
          typeof block.id === "string" &&
          typeof block.name === "string"
        ) {
          pending.set(block.id, block.name);
        }
      }
    } else if (m.role === "toolResult" && typeof m.toolCallId === "string") {
      pending.delete(m.toolCallId);
    }
  }
  if (pending.size === 0) return 0;
  const now = Date.now();
  for (const [toolCallId, toolName] of pending) {
    sm.appendMessage({
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text: INTERRUPTED_TOOL_RESULT }],
      isError: true,
      timestamp: now,
    });
  }
  return pending.size;
}
