/**
 * `watch_history`: what the owner's watches saw. Read tier, so a daily-briefing task can ask without an
 * approval, and an entry can be named the way lists show it rather than by a UUID.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { entryName, type CronStore } from "../store.ts";
import type { WatchHistoryRow, WatchStore } from "./store.ts";

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

const historyParams = Type.Object({
  entry: Type.Optional(Type.String({ description: "Only this watch: its id prefix, name, or label" })),
  since: Type.Optional(Type.String({ description: 'Start time: ISO, or "today", "24h", "7d"' })),
  important_only: Type.Optional(Type.Boolean({ description: "Only items triage marked important" })),
  limit: Type.Optional(Type.Number({ description: "How many rows, newest first (default 50, max 200)" })),
});

/** The UTC instant of local midnight for `now` in `timeZone`. */
export function startOfDayIn(now: Date, timeZone: string): Date {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const parts = fmt.formatToParts(now);
  const get = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  const y = get("year"), m = get("month"), d = get("day");
  const guess = Date.UTC(y, m - 1, d);
  // The offset at that instant, from what the zone calls the same moment.
  const there = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  }).formatToParts(new Date(guess));
  const gp = (t: string) => Number(there.find((p) => p.type === t)!.value);
  const asThere = Date.UTC(gp("year"), gp("month") - 1, gp("day"), gp("hour"), gp("minute"), gp("second"));
  return new Date(guess - (asThere - guess));
}

/** Parses the tool's `since`; undefined means no lower bound; a string is the error. */
export function parseSince(text: string | undefined, now: Date, timeZone: string): Date | undefined | string {
  if (text === undefined) return undefined;
  const t = text.trim().toLowerCase();
  if (!t) return undefined;
  if (t === "today") return startOfDayIn(now, timeZone);
  if (t === "24h") return new Date(now.getTime() - 24 * 3600_000);
  if (t === "7d") return new Date(now.getTime() - 7 * 24 * 3600_000);
  const d = new Date(text.trim());
  return Number.isNaN(d.getTime()) ? `I could not read the time ${JSON.stringify(text)}. Use ISO, "today", "24h", or "7d".` : d;
}

/** Resolves an id prefix, an exact name, or the label a list would show. */
function findWatch(cron: CronStore, ref: string): { id: string; name: string } | undefined {
  const key = ref.trim().toLowerCase();
  if (!key) return undefined;
  const entries = cron.list().filter((e) => e.kind === "watch");
  const e = entries.find((x) => x.id.toLowerCase().startsWith(key))
    ?? entries.find((x) => (x.name ?? "").toLowerCase() === key)
    ?? entries.find((x) => entryName(x).toLowerCase() === key);
  return e ? { id: e.id, name: entryName(e) } : undefined;
}

export function watchHistoryTool(watch: WatchStore, cron: CronStore, o: { timeZone: string; now?(): Date }): ToolDefinition<typeof historyParams> {
  const now = o.now ?? (() => new Date());
  return {
    name: "watch_history",
    label: "Watch history",
    description: "Read what watches saw: each triaged item with its time, entry and summary.",
    parameters: historyParams,
    async execute(_id, args) {
      let entryId: string | undefined;
      let nameOf: (id: string) => string = (id) => id;
      if (args.entry !== undefined) {
        const found = findWatch(cron, args.entry);
        if (!found) return result(`No watch entry ${args.entry}.`, true);
        entryId = found.id;
        nameOf = () => found.name;
      } else {
        const names = new Map(cron.list().filter((e) => e.kind === "watch").map((e) => [e.id, entryName(e)]));
        nameOf = (id) => names.get(id) ?? id;
      }
      const since = parseSince(args.since, now(), o.timeZone);
      if (typeof since === "string") return result(since, true);
      const limit = Math.min(200, Math.max(1, Math.floor(args.limit ?? 50)));
      const rows: WatchHistoryRow[] = watch.history({
        ...(entryId !== undefined ? { entryId } : {}),
        ...(since !== undefined ? { since } : {}),
        ...(args.important_only ? { importantOnly: true } : {}),
        limit,
      });
      if (rows.length === 0) return result("No watch history.");
      return result(rows.map((r) =>
        `${r.at.toISOString()} · ${nameOf(r.entryId)} · ${r.important ? "important" : "—"} · ${r.summary || "(no summary)"}`,
      ).join("\n"));
    },
  };
}
