/** How many sessions the chat page's list shows before "Show more". */
export const SESSION_LIST_LIMIT = 8;

/**
 * The sessions the list shows: the first `limit` (items arrive newest first), plus the active session and running
 * ones wherever they sit, so collapsing never hides the session the owner is on or one that is working. Server order
 * is kept.
 */
export function visibleSessions<T extends { id: string; running: boolean }>(
  items: readonly T[],
  opts: { expanded: boolean; activeId?: string | null; limit?: number },
): { shown: T[]; hidden: number } {
  const limit = opts.limit ?? SESSION_LIST_LIMIT;
  if (opts.expanded || items.length <= limit) return { shown: [...items], hidden: 0 };
  const shown = items.filter((s, i) => i < limit || s.running || s.id === opts.activeId);
  return { shown, hidden: items.length - shown.length };
}
