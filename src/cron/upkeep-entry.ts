import { log as defaultLog, type Logger } from "../log.ts";
import { UPKEEP_NAME, UPKEEP_PROMPT, UPKEEP_PROMPT_V1, UPKEEP_PROMPT_V2, UPKEEP_SCHEDULE, UPKEEP_SEEDED_KEY } from "../memory/upkeep.ts";
import type { MetaStore } from "../store/db.ts";
import { SILENT_PLACE, type CronEntry, type CronStore } from "./store.ts";

/** Built-in upkeep prompts from earlier versions; a seeded entry still holding one is upgraded at startup. */
const OLD_UPKEEP_PROMPTS: readonly string[] = [UPKEEP_PROMPT_V1, UPKEEP_PROMPT_V2];

/**
 * Seeds the built-in nightly upkeep cron task once in `rho.db`. If the owner later deletes it,
 * the meta key remains set so it is not recreated on future startups.
 */
export function ensureUpkeepEntry(
  store: CronStore,
  meta: MetaStore,
  o: { now: Date; timeZone: string; timeoutSeconds: number; log?: Logger },
): CronEntry | undefined {
  const log = o.log ?? defaultLog;
  if (meta.get(UPKEEP_SEEDED_KEY) === "1") {
    // The prompt lives in the entry's body. Refresh it only when its body is still exactly a built-in
    // one; a body the owner edited is theirs and stays.
    const entry = store.list().find((e) => e.upkeep);
    if (entry && OLD_UPKEEP_PROMPTS.includes(entry.body)) {
      store.update(entry.id, { body: UPKEEP_PROMPT });
      log.info("upkeep entry: updated its built-in prompt to the current one", "cron");
    }
    return undefined;
  }
  const entry = store.add({
    kind: "task",
    role: "memory",
    upkeep: true,
    name: UPKEEP_NAME,
    body: UPKEEP_PROMPT,
    schedule: { kind: "cron", expr: UPKEEP_SCHEDULE },
    place: SILENT_PLACE,
    preGrants: [],
    paused: false,
    timeoutSeconds: o.timeoutSeconds,
    now: o.now,
    timeZone: o.timeZone,
  });
  meta.set(UPKEEP_SEEDED_KEY, "1");
  return entry;
}
