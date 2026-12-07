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

const GOAL_START_LEAD = "[Goal started]\n";
const GOAL_CONTINUE_RE = /^\[Continuing goal \(round (\d+)\)\]\n/;
const LEARN_LEAD = "[Learn]\n";

/** Prompt sent to start round 1 of a `/goal`. */
export function goalStartPrompt(goalText: string): string {
  return `${GOAL_START_LEAD}Work toward the goal: ${goalText}`;
}

/** Prompt sent to begin the next `/goal` round after the judge returned CONTINUE. */
export function goalContinuePrompt(round: number, whatIsLeft: string, goalText: string): string {
  return `[Continuing goal (round ${round})]\nContinue working toward the goal: ${goalText}\nRemaining work: ${whatIsLeft}`;
}

/** Prompt sent by `/learn` to turn a conversation's working method into a skill. */
export function learnPrompt(focus: string): string {
  const cleanFocus = focus.replace(/[\r\n]+/g, " ").trim();
  return [
    `${LEARN_LEAD}Turn what actually worked in this conversation into a reusable skill at <agentDir>/skills/<name>/SKILL.md (the skills directory named in your system prompt).`,
    ...(cleanFocus ? [`Focus: ${cleanFocus}`] : []),
    "- First check existing skills with `skill_list`: if a skill for the same task already exists, update it instead of creating a second one.",
    "- Include frontmatter with `name` and a `description` saying when to use the skill.",
    "- Write the steps that worked, the tools used, and the pitfalls hit together with the right way through each.",
    "- When a focus is given, use it to choose what to learn from this conversation.",
    "- Reply in one line with what was saved, or say that nothing in this conversation is worth a skill.",
  ].join("\n");
}

export type InternalPrompt =
  | { event: "resumed" }
  | { event: "revised" }
  | { event: "goal_start" }
  | { event: "goal_continue"; round: number }
  | { event: "learn" }
  | { event: "subagent"; subagent: string; ok: boolean };

/** What a stored user message is when rho sent it, or undefined for the owner's own words. */
export function internalPrompt(text: string): InternalPrompt | undefined {
  if (text === RESUME_PROMPT) return { event: "resumed" };
  if (text.startsWith(REVISE_LEAD)) return { event: "revised" };
  if (text.startsWith(GOAL_START_LEAD)) return { event: "goal_start" };
  if (text.startsWith(LEARN_LEAD)) return { event: "learn" };
  const gm = GOAL_CONTINUE_RE.exec(text);
  if (gm) return { event: "goal_continue", round: Number(gm[1]) };
  const m = /^\[Subagent (\S+) (finished \([^)\n]*\)|failed)\]\n/.exec(text);
  if (m) return { event: "subagent", subagent: m[1]!, ok: m[2] !== "failed" };
  return undefined;
}
