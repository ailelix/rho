/**
 * What a "Saved and applied" notice must add so it stays true: some live keys reach only what starts after the save.
 * - models: roles, providers and models: an open chat session keeps the model its agent opened with.
 * - sessions: memory nudge and idle-refresh values are read when an agent opens.
 * - goal: a running /goal copied its limits when it started.
 */
export type LiveNote = "models" | "sessions" | "goal";

const SESSION_KEYS = new Set(["memory.nudge_every_turns", "memory.nudge_every_minutes", "memory.idle_refresh_minutes"]);

export function liveNotes(applied: string[]): LiveNote[] {
  const notes: LiveNote[] = [];
  if (applied.some((k) => k.startsWith("roles.") || k.startsWith("providers.") || k.startsWith("models."))) notes.push("models");
  if (applied.some((k) => SESSION_KEYS.has(k))) notes.push("sessions");
  if (applied.some((k) => k.startsWith("goal."))) notes.push("goal");
  return notes;
}
