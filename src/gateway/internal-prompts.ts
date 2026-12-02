/**
 * Prompts rho itself sends into a session: they are stored as user messages, so the transcript replay
 * recognises them here and shows an event instead of the owner's words.
 */

/** Continuation message sent when a cut-off run resumes after a restart or crash. */
export const RESUME_PROMPT =
  "rho restarted while you were working on this run. Carry on from where you stopped. Before redoing any action that changes state, check the current state first so you do not repeat work that already took effect.";

const REVISE_LEAD = "Your reply was reviewed and held back for this reason: ";

/** Asks the agent to revise a reply that reflect held back. */
export function revisePrompt(kind: "CONCERN" | "BLOCKER", note: string, ownerText: string): string {
  return `${REVISE_LEAD}${kind} — ${note}\n\nWhat the user asked: ${ownerText}\n\nRevise your reply so it is accurate and still answers them. Post the revised reply only.`;
}

/** A background subagent's result, sent to its parent session. */
export function subagentReport(short: string, r: { failed: string } | { outcome: string; rendered: string }): string {
  return "failed" in r ? `[Subagent ${short} failed]\n⚠️ ${r.failed}` : `[Subagent ${short} finished (${r.outcome})]\n${r.rendered}`;
}

export type InternalPrompt =
  | { event: "resumed" }
  | { event: "revised" }
  | { event: "subagent"; subagent: string; ok: boolean };

/** What a stored user message is when rho sent it, or undefined for the owner's own words. */
export function internalPrompt(text: string): InternalPrompt | undefined {
  if (text === RESUME_PROMPT) return { event: "resumed" };
  if (text.startsWith(REVISE_LEAD)) return { event: "revised" };
  const m = /^\[Subagent (\S+) (finished \([^)\n]*\)|failed)\]\n/.exec(text);
  if (m) return { event: "subagent", subagent: m[1]!, ok: m[2] !== "failed" };
  return undefined;
}
