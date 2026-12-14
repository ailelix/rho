/**
 * One page at a time can hold unsaved work (the Memory page's editor). It registers a guard saying whether leaving
 * would lose something; navigation asks before it goes.
 */
let guard: (() => boolean) | null = null;

/** Registers the current page's "would leaving lose unsaved work?" check; null clears it. */
export function setLeaveGuard(fn: (() => boolean) | null): void {
  guard = fn;
}

/** Whether navigation may go ahead: nothing unsaved, or the owner confirmed through `ask`. */
export function canLeave(ask: () => boolean): boolean {
  return !guard?.() || ask();
}
