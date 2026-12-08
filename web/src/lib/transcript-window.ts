export const WINDOW_STEP = 30;

export function initialWindowStart(length: number): number {
  return Math.max(0, length - WINDOW_STEP);
}

export function earlierWindowStart(start: number): number {
  return Math.max(0, start - WINDOW_STEP);
}

/** Distance from the bottom, in px, under which the transcript counts as "at the bottom". */
export const PIN_SLACK_PX = 8;

export function isAtBottom(scrollTop: number, clientHeight: number, scrollHeight: number): boolean {
  return scrollHeight - (scrollTop + clientHeight) <= PIN_SLACK_PX;
}

/** The window start after a frame: "append" (any live item) keeps it; "welcome"/"history" reset it to the tail. */
export function windowOnFrame(start: number, frame: "welcome" | "history" | "append", length: number): number {
  if (frame === "append") return start;
  return initialWindowStart(length);
}
