export const SWITCH_TIMEOUT_MS = 10_000;
export const LOADING_DELAY_MS = 150;

export interface SwitchState {
  /** Session id, "new", or null when idle. */
  target: string | null;
  outstanding: number;
  startedAt: number;
}

export const IDLE: SwitchState = { target: null, outstanding: 0, startedAt: 0 };

export function startSwitch(s: SwitchState, target: string, now: number): SwitchState {
  return { target, outstanding: s.outstanding + 1, startedAt: now };
}

export function onHistoryFrame(s: SwitchState): SwitchState {
  if (s.outstanding <= 1) return IDLE;
  return { target: s.target, outstanding: s.outstanding - 1, startedAt: s.startedAt };
}

export function resetSwitch(): SwitchState {
  return IDLE;
}

export function isTimedOut(s: SwitchState, now: number): boolean {
  return s.target !== null && now - s.startedAt >= SWITCH_TIMEOUT_MS;
}

export function showLoadingLine(s: SwitchState, now: number): boolean {
  return s.target !== null && now - s.startedAt >= LOADING_DELAY_MS;
}

export function activeSessionId(
  s: SwitchState,
  sessions: { id: string; attachedHere: boolean }[],
): string | undefined {
  if (s.target !== null) return s.target === "new" ? undefined : s.target;
  return sessions.find((item) => item.attachedHere)?.id;
}
