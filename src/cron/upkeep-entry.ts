import { UPKEEP_NAME, UPKEEP_PROMPT, UPKEEP_SCHEDULE, UPKEEP_SEEDED_KEY } from "../memory/upkeep.ts";
import type { MetaStore } from "../store/db.ts";
import { SILENT_PLACE, type CronEntry, type CronStore } from "./store.ts";

/**
 * Seeds the built-in nightly upkeep cron task once in `rho.db`. If the owner later deletes it,
 * the meta key remains set so it is not recreated on future startups.
 */
export function ensureUpkeepEntry(
  store: CronStore,
  meta: MetaStore,
  o: { now: Date; timeZone: string; timeoutSeconds: number },
): CronEntry | undefined {
  if (meta.get(UPKEEP_SEEDED_KEY) === "1") return undefined;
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
