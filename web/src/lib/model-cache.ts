/**
 * When the WebUI's model lists (the pickers' hints) are fetched again. The page is a single-page app that stays
 * open for days, so a list loaded once would keep upstream renames and saved overrides out of the hints.
 */

/** The same as the server catalog's max age: a list older than this is fetched again when a picker wants it. */
export const MODEL_LISTS_MAX_AGE_MS = 10 * 60_000;

export function listsNeedReload(o: { loadedAt: number | undefined; now: number; invalidated: boolean }): boolean {
  return o.invalidated || o.loadedAt === undefined || o.now - o.loadedAt >= MODEL_LISTS_MAX_AGE_MS;
}

/** Whether keys a save applied change what the lists hold: providers, model overrides, or provider keys. */
export function touchesModelLists(appliedKeys: readonly string[]): boolean {
  return appliedKeys.some((k) => k.startsWith("providers.") || k.startsWith("models.") || k.startsWith("env."));
}
