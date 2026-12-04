import { beforeEach, describe, expect, test } from "bun:test";
import { CronStore, type CronEntry } from "../../../src/cron/store.ts";
import { watchHistoryTool, parseSince, startOfDayIn } from "../../../src/cron/watch/history.ts";
import { WatchStore } from "../../../src/cron/watch/store.ts";
import { openDb } from "../../../src/store/db.ts";

const TZ = "UTC";
const NOW = new Date("2026-12-04T12:00:00Z");
let db: ReturnType<typeof openDb>;
let cron: CronStore;
let watch: WatchStore;
beforeEach(() => {
  db = openDb(":memory:");
  cron = new CronStore(db);
  watch = new WatchStore(db);
});

const entry = (name: string, over: Partial<Omit<CronEntry, "id" | "createdAt" | "nextAt">> = {}) => cron.add({
  kind: "watch", name, body: "", criteria: name, gate: { type: "script", script: "x.sh" },
  schedule: { kind: "cron", expr: "0 * * * *" }, place: "discord:dm-1", preGrants: [], paused: false,
  timeoutSeconds: 60, now: NOW, timeZone: TZ, ...over,
});

type Executable = {
  execute(id: string, args: unknown): Promise<{ content: { text: string }[]; isError?: boolean }>;
};

async function textOf(args: Record<string, unknown>): Promise<string> {
  const tool = watchHistoryTool(watch, cron, { timeZone: TZ, now: () => NOW }) as unknown as Executable;
  return (await tool.execute("1", args)).content[0]!.text;
}

describe("watch_history", () => {
  test("says so when there is none", async () => {
    expect(await textOf({})).toBe("No watch history.");
  });

  test("lines carry time, entry, importance and summary, newest first", async () => {
    const a = entry("Bank mail");
    watch.addHistory([
      { entryId: a.id, at: new Date("2026-12-04T10:00:00Z"), item: "x", important: true, summary: "money moved" },
      { entryId: a.id, at: new Date("2026-12-04T11:00:00Z"), item: "y", important: false, summary: "newsletter" },
    ]);
    const lines = (await textOf({})).split("\n");
    expect(lines[0]).toBe("2026-12-04T11:00:00.000Z · Bank mail · — · newsletter");
    expect(lines[1]).toBe("2026-12-04T10:00:00.000Z · Bank mail · important · money moved");
  });

  test("filters by entry by id prefix or name, and by importance", async () => {
    const a = entry("Bank mail");
    const b = entry("Build failures");
    watch.addHistory([
      { entryId: a.id, at: NOW, item: "a", important: true, summary: "bank" },
      { entryId: b.id, at: NOW, item: "b", important: false, summary: "build" },
    ]);
    expect(await textOf({ entry: a.id.slice(0, 8) })).toContain("bank");
    expect(await textOf({ entry: a.id.slice(0, 8) })).not.toContain("build");
    expect(await textOf({ entry: "build failures" })).toContain("build");
    expect(await textOf({ important_only: true })).not.toContain("build");
    const bad = watchHistoryTool(watch, cron, { timeZone: TZ, now: () => NOW }) as unknown as Executable;
    expect(await bad.execute("1", { entry: "nope" })).toMatchObject({ isError: true });
  });

  test("since accepts today, 24h, 7d and ISO; bad text is an error", async () => {
    const a = entry("Mail");
    watch.addHistory([
      { entryId: a.id, at: new Date("2026-11-20T10:00:00Z"), item: "old", important: false, summary: "old" },
      { entryId: a.id, at: new Date("2026-12-03T13:00:00Z"), item: "day", important: false, summary: "day" },
      { entryId: a.id, at: new Date("2026-12-04T10:00:00Z"), item: "new", important: false, summary: "new" },
    ]);
    expect(await textOf({ since: "today" })).toContain("new");
    expect(await textOf({ since: "today" })).not.toContain("day");
    expect(await textOf({ since: "24h" })).toContain("day");
    expect(await textOf({ since: "24h" })).not.toContain("old");
    expect(await textOf({ since: "7d" })).not.toContain("old");
    expect(await textOf({ since: "2026-12-04T00:00:00Z" })).toContain("new");
    expect(await textOf({ since: "someday" })).toContain("could not read the time");
    expect(parseSince("24h", NOW, TZ)).toEqual(new Date("2026-12-03T12:00:00Z"));
    expect(startOfDayIn(NOW, TZ)).toEqual(new Date("2026-12-04T00:00:00Z"));
  });

  test("limit defaults to 50 and caps at 200", async () => {
    const a = entry("Mail");
    watch.addHistory(Array.from({ length: 205 }, (_, i) => ({
      entryId: a.id, at: new Date(NOW.getTime() + i), item: `i${i}`, important: false, summary: `s${i}`,
    })));
    expect((await textOf({})).split("\n")).toHaveLength(50);
    expect((await textOf({ limit: 1000 })).split("\n")).toHaveLength(200);
    expect((await textOf({ limit: 2 })).split("\n")).toHaveLength(2);
  });

  test("a non-watch entry is not a watch", async () => {
    const task = entry("Task", { kind: "task", body: "x" });
    const tool = watchHistoryTool(watch, cron, { timeZone: TZ, now: () => NOW }) as unknown as Executable;
    expect(await tool.execute("1", { entry: task.id })).toMatchObject({ isError: true });
  });
});
