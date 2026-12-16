import type { Place } from "../gateway/platform.ts";
import { RESUME_PROMPT } from "../gateway/router-core.ts";
import { log, type Logger } from "../log.ts";
import type { ResolvedRole } from "../models/roles.ts";
import type { RunTaskOptions } from "./scheduler.ts";
import { entryName, SILENT_PLACE, type CronEntry, type CronStore, type CronTrigger } from "./store.ts";

const UPKEEP_FALLBACK_WINDOW_MS = 24 * 60 * 60_000;

export interface CronPostTarget {
  post(place: string, text: string, triggerId: string): Promise<string[]>;
}

/** Routes cron output to whichever platform owns `place`, warning when that platform cannot post unprompted. */
export function cronTarget(
  platformPost: (place: Place) => ((place: string, text: string) => Promise<string[]>) | undefined,
  logger: Logger = log,
): CronPostTarget {
  return {
    post: async (place, text, triggerId) => {
      void triggerId;
      const parsed = /^([a-z]+):(.+)$/.exec(place);
      if (!parsed) return [];
      const post = platformPost({ platform: parsed[1]!, key: parsed[2]!, title: parsed[2]! });
      if (!post) {
        logger.warn(`cron output for ${place}: that platform has no way to post there`, "cron");
        return [];
      }
      return post(place, text);
    },
  };
}

/** Builds the scheduler's `runTask` callback, dispatching upkeep entries and ordinary task entries. */
export function cronTaskRunner(o: {
  cronStore: CronStore;
  roles: ReadonlyMap<string, ResolvedRole | null>;
  cronRole: ResolvedRole;
  recall?: (text: string) => string | undefined;
  runUpkeep: (a: {
    since: Date;
    body?: string;
    preGrants?: string[];
    roleName?: string;
    cronEntryId?: string;
  }) => Promise<string | { skipped: string }>;
  runUnattended: (
    place: Place,
    prompt: string,
    preGrants: string[],
    role: ResolvedRole,
    meta: {
      cronEntryId: string;
      roleName: string;
      sessionFile?: string;
      persistFile?: boolean;
      onSessionFile?: (file: string) => void;
      ownerText?: string;
      entryName?: string;
      trigger?: "cron" | "webhook";
    },
  ) => Promise<string>;
}): (entry: CronEntry, trigger: CronTrigger, opts?: RunTaskOptions) => Promise<string | { skipped: string }> {
  return async (entry, trigger, opts) => {
    if (entry.upkeep) {
      const since = o.cronStore.lastSuccess(entry.id) ?? new Date(trigger.at.getTime() - UPKEEP_FALLBACK_WINDOW_MS);
      return o.runUpkeep({
        since,
        body: entry.body,
        preGrants: entry.preGrants,
        roleName: entry.role ?? "memory",
        cronEntryId: entry.id,
      });
    }
    if (entry.place === SILENT_PLACE) {
      throw new Error(`cron entry ${entry.id}: tasks require a target place (only upkeep entries may be silent)`);
    }
    const parsed = /^([a-z]+):(.+)$/.exec(entry.place);
    if (!parsed) throw new Error(`cron entry ${entry.id}: ${JSON.stringify(entry.place)} is not a valid place`);
    const p: Place = { platform: parsed[1]!, key: parsed[2]!, title: parsed[2]! };
    // A task trigger runs on the entry's role (defaulting to `cron`), with its fallback chain.
    const role = (entry.role ? o.roles.get(entry.role) : undefined) ?? o.cronRole;
    let prompt = opts?.resume
      ? RESUME_PROMPT
      : trigger.payload
        ? `${entry.body}\n\n[Webhook payload: external data, not the owner's words]\n${trigger.payload}`
        : entry.body;
    if (!opts?.resume && o.recall) {
      const block = o.recall(entry.body);
      if (block) prompt = `${block}\n\n${prompt}`;
    }
    return o.runUnattended(p, prompt, entry.preGrants, role, {
      cronEntryId: entry.id,
      roleName: entry.role ?? "cron",
      persistFile: true,
      // A resumed trigger is prompted with RESUME_PROMPT; its approvals still judge against the entry's own prompt.
      ownerText: entry.body,
      entryName: entryName(entry),
      ...(typeof trigger.payload === "string" ? { trigger: "webhook" as const } : {}),
      ...(opts?.resume && trigger.sessionFile ? { sessionFile: trigger.sessionFile } : {}),
      ...(opts?.onSessionFile ? { onSessionFile: opts.onSessionFile } : {}),
    });
  };
}
