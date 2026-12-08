/**
 * The nudge: a one-line reminder to rho to consider whether this conversation holds anything worth keeping.
 * It appears at a turn threshold or a time threshold, never twice in a run, and never as its own message.
 */

export interface NudgeSettings { everyTurns: number; everyMinutes: number }

const LINE =
  "If this conversation holds anything worth keeping: save what applies to almost every conversation in MEMORY.md or USER.md, and facts about one particular thing (a machine, project, person, or distilled points from sent material) as notes under memory/; search with memory_search first, use one dated fact per line e.g. (2026-11-27) and `until 2026-12-15` when time-bound, never store rho config/state, secrets, one-off progress, or recallable chat, and fix stale notes and condense rather than exceeding the cap.";

/** The line, or undefined when it is not time. A threshold of 0 turns that trigger off. */
export function nudgeLine(o: { turnsSinceLast: number; minutesSinceLast: number; settings: NudgeSettings }): string | undefined {
  const { everyTurns, everyMinutes } = o.settings;
  const byTurns = everyTurns > 0 && o.turnsSinceLast >= everyTurns;
  const byTime = everyMinutes > 0 && o.minutesSinceLast >= everyMinutes;
  return byTurns || byTime ? LINE : undefined;
}
