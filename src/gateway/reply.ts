export interface MessageLike { role: string; content?: unknown; stopReason?: string; errorMessage?: string }
export type Reply =
  | { kind: "text"; text: string }
  | { kind: "error"; message: string }
  | { kind: "aborted" }
  | { kind: "empty" };

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((p): p is { type: "text"; text: string } => p?.type === "text" && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

export function replyFromMessages(newMessages: readonly MessageLike[]): Reply {
  const last = [...newMessages].reverse().find((m) => m.role === "assistant");
  if (!last) return { kind: "empty" };
  if (last.stopReason === "error") return { kind: "error", message: last.errorMessage ?? "unknown error" };
  if (last.stopReason === "aborted") return { kind: "aborted" };
  const text = textOf(last.content);
  return text.trim() ? { kind: "text", text } : { kind: "empty" };
}

export function renderReply(r: Reply, limitNote?: string): string {
  const body =
    r.kind === "text" ? r.text
    : r.kind === "error" ? `⚠️ Something went wrong: ${r.message}`
    : r.kind === "aborted" ? "Stopped."
    : "Done (no text reply).";
  return limitNote ? `${body}\n\n${limitNote}` : body;
}
