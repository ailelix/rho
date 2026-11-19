/**
 * The nudge: a one-line reminder to rho to consider whether this conversation holds anything worth keeping.
 * It appears at a turn threshold or a time threshold, never twice in a run, and never as its own message.
 */

export interface NudgeSettings { everyTurns: number; everyMinutes: number }

const LINE =
  "If anything from this conversation is worth keeping, write it into MEMORY.md (rho's notes) or USER.md (about the owner) now; condense a file rather than letting it grow past its cap.";

/** The line, or undefined when it is not time. A threshold of 0 turns that trigger off. */
export function nudgeLine(o: { turnsSinceLast: number; minutesSinceLast: number; settings: NudgeSettings }): string | undefined {
  const { everyTurns, everyMinutes } = o.settings;
  const byTurns = everyTurns > 0 && o.turnsSinceLast >= everyTurns;
  const byTime = everyMinutes > 0 && o.minutesSinceLast >= everyMinutes;
  return byTurns || byTime ? LINE : undefined;
}
