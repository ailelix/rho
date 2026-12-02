import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tierOf } from "../../src/approval/policy.ts";
import { CommandRegistry, coreCommands } from "../../src/gateway/commands.ts";
import type { Place } from "../../src/gateway/platform.ts";
import { cronCommand, cronHistoryTool, cronTools, describeEntry, findEntry, scheduleOf } from "../../src/cron/tools.ts";
import { CronStore, SILENT_PLACE, type CronEntry } from "../../src/cron/store.ts";
import { openDb } from "../../src/store/db.ts";

const TZ = "UTC";
const NOW = new Date("2026-11-20T08:00:00Z");
const place: Place = { platform: "discord", key: "dm-1", title: "DM" };

let dir: string;
let db: ReturnType<typeof openDb>;
let store: CronStore;
let nudges: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-ctools-"));
  db = openDb(join(dir, "rho.db"));
  store = new CronStore(db);
  nudges = 0;
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

const ctx = () => ({
  store, timeZone: TZ, now: () => NOW, timeoutSeconds: 300, ownPlace: () => place, scheduler: { nudge: () => { nudges++; } },
});

/** The engine passes more arguments than these tools use; the tests call them the way the engine does. */
type Executable = { execute(id: string, args: unknown, ctx?: unknown, a?: unknown, b?: unknown): Promise<unknown> };
const run = (tool: unknown, args: unknown): Promise<unknown> => (tool as Executable).execute("1", args, undefined, undefined, undefined);

const entry = (over: Partial<Omit<CronEntry, "id" | "createdAt" | "nextAt">> = {}) =>
  store.add({
    kind: "task", body: "summarise the repo", schedule: { kind: "cron", expr: "0 9 * * *" },
    place: "discord:dm-1", preGrants: [], paused: false, timeoutSeconds: 300, now: NOW, timeZone: TZ, ...over,
  });

describe("tiers", () => {
  test("reading the schedule needs no approval; creating and changing entries do", () => {
    // Listing entries and reading their triggers are reads; an unattended run may do both.
    expect(tierOf({ tool: "cron_history", input: {} })).toBe("read");
    expect(tierOf({ tool: "cron_list", input: {} })).toBe("read");
    for (const tool of ["cron_add", "cron_control", "cron_edit"]) {
      expect(tierOf({ tool, input: {} })).toBe("write");
    }
  });
});

describe("cron_add pre-grants", () => {
  const add = () => cronTools(ctx()).find((t) => t.name === "cron_add")!;
  const args = (pre_grants: string[]) => ({ name: "X", kind: "task", body: "x", schedule: "0 9 * * *", pre_grants });

  test("a narrow pre-grant is stored", async () => {
    const r = (await run(add(), args(["Bash(npm test*)", "Write(/home/o/notes/**)"]))) as { isError?: boolean };
    expect(r.isError).toBeUndefined();
    expect(store.list()[0]!.preGrants).toEqual(["Bash(npm test*)", "Write(/home/o/notes/**)"]);
  });

  test("a bare Bash, Bash(*), Write(/**) or malformed pre-grant is refused with a clear error and nothing is stored", async () => {
    for (const bad of [
      "Bash", "Bash(*)", "bash(* )", "Write(/**)", "Write", "Edit(**)", "Write(~/**)",
      "Write(@/**)", "Write(/tmp/../**)", "Write(/./**)", "Edit(a/../**)", "Write(~/../**)", "Write(file:///**)",
      "*", "mcp__*", "Bash(rm", "Nope(x)",
    ]) {
      const r = (await run(add(), args(["Bash(ls*)", bad]))) as { isError?: boolean; content: { text: string }[] };
      expect(r.isError).toBe(true);
      expect(r.content[0]!.text).toStartWith(`Not created: the pre-grant ${bad} is refused: `);
    }
    expect(store.list()).toEqual([]);
  });
});

describe("scheduleOf", () => {
  test("a wall time is a one-off, a five-field expression is cron", () => {
    expect(scheduleOf("2026-11-20 09:00", TZ, NOW)).toEqual({ kind: "once", at: new Date("2026-11-20T09:00:00Z") });
    expect(scheduleOf("0 9 * * 1-5", TZ, NOW)).toEqual({ kind: "cron", expr: "0 9 * * 1-5" });
    expect(scheduleOf("2026-11-20T09:00:00Z", TZ, NOW)).toEqual({ kind: "once", at: new Date("2026-11-20T09:00:00Z") });
  });
  test("nonsense is refused", () => {
    expect(() => scheduleOf("whenever", TZ, NOW)).toThrow();
  });
});

describe("cron_history", () => {
  test("lists triggers newest first and says when there are none", async () => {
    const tool = cronHistoryTool(store);
    const empty = await run(tool, {});
    expect(JSON.stringify(empty)).toContain("No cron triggers");
    const e = entry();
    const t = store.claim(e, e.nextAt!, NOW, TZ);
    store.finish(t.id, { status: "done", output: "all quiet" });
    const out = JSON.stringify(await run(tool, { limit: 10 }));
    expect(out).toContain("done");
    expect(out).toContain("all quiet");

    const byPrefix = JSON.stringify(await run(tool, { entry: e.id.slice(0, 8), limit: 10 }));
    expect(byPrefix).toContain("all quiet");
    const unknown = JSON.stringify(await run(tool, { entry: "nonexistent" }));
    expect(unknown).toContain("No cron entry nonexistent.");
  });
});

describe("cron_add", () => {
  test("creates an entry for the place the agent is in, and nudges the scheduler", async () => {
    const [add] = cronTools(ctx());
    const r = await run(add, { name: "Clean up", kind: "task", body: "clean up", schedule: "0 9 * * *" });
    expect(JSON.stringify(r)).toContain("Created");
    const [e] = store.list();
    expect(e!.name).toBe("Clean up");
    expect(e!.place).toBe("discord:dm-1");
    expect(e!.preGrants).toEqual([]);
    expect(nudges).toBe(1);
  });

  test("a blank name is refused and nothing is stored", async () => {
    const [add] = cronTools(ctx());
    const r = (await run(add, { name: "  ", kind: "task", body: "x", schedule: "0 9 * * *" })) as { isError?: boolean };
    expect(r.isError).toBe(true);
    expect(store.list()).toEqual([]);
  });

  test("a bad schedule is an error result, not a throw", async () => {
    const [add] = cronTools(ctx());
    const r = await run(add, { name: "X", kind: "task", body: "x", schedule: "later" });
    expect(JSON.stringify(r)).toContain("isError");
  });

  test("pre-grants are stored with the entry", async () => {
    const [add] = cronTools(ctx());
    await run(add, { name: "X", kind: "task", body: "x", schedule: "0 9 * * *", pre_grants: ["Bash(rm -r*)"] });
    expect(store.list()[0]!.preGrants).toEqual(["Bash(rm -r*)"]);
  });
});

describe("cron_control", () => {
  test("pause, resume and delete by id or its 8 characters", async () => {
    const [, , control] = cronTools(ctx());
    const e = entry();
    const short = e.id.slice(0, 8);
    await run(control, { id: short, action: "pause" });
    expect(store.get(e.id)?.paused).toBe(true);
    await run(control, { id: short, action: "resume" });
    expect(store.get(e.id)?.paused).toBe(false);
    expect(nudges).toBe(1);
    await run(control, { id: short, action: "delete" });
    expect(store.get(e.id)).toBeUndefined();
  });

  test("an unknown id says so", async () => {
    const [, , control] = cronTools(ctx());
    const r = await run(control, { id: "nope", action: "pause" });
    expect(JSON.stringify(r)).toContain("No cron entry");
  });
});

describe("/cron", () => {
  const run = (args: string) => {
    const cmd = cronCommand({ store, timeZone: TZ, now: () => NOW, timeoutSeconds: 300, scheduler: { nudge: () => { nudges++; } } });
    return cmd.run({ place, out: {} as never, args, router: {} as never });
  };

  test("no argument lists entries, or says there are none", async () => {
    expect(await run("")).toBe("No cron entries.");
    entry();
    const listed = await run("");
    expect(listed).toContain("task");
    expect(listed).toContain("discord:dm-1");
  });

  test("pause, resume and delete reply with what happened", async () => {
    const e = entry();
    const short = e.id.slice(0, 8);
    expect(await run(`pause ${short}`)).toBe(`Paused ${short}.`);
    expect(await run(`resume ${short}`)).toBe(`Resumed ${short}.`);
    expect(await run(`delete ${short}`)).toBe(`Deleted ${short}.`);
    expect(await run(`delete ${short}`)).toBe(`No cron entry ${short}.`);
  });

  test("add takes a time and the rest as the body", async () => {
    const r = await run("add 0 9 * * * summarise the repo");
    expect(r).toContain("Created");
    const [e] = store.list();
    expect(e!.schedule).toEqual({ kind: "cron", expr: "0 9 * * *" });
    expect(e!.body).toBe("summarise the repo");
    expect(e!.place).toBe("discord:dm-1");
  });

  test("add with a wall time makes a task, not a job with a sentence for a script", async () => {
    const r = await run("add 2026-11-20 09:00 remember the milk");
    expect(r).toContain("Created");
    const [e] = store.list();
    expect(e!.schedule).toEqual({ kind: "once", at: new Date("2026-11-20T09:00:00Z") });
    expect(e!.kind).toBe("task");
    expect(e!.body).toBe("remember the milk");
  });

  test("a bad time or an empty body is refused", async () => {
    expect(await run("add whenever")).toContain("could not read that time");
    expect(await run("add 0 9 * * *")).toContain("needs something to do");
  });

  test("unknown subcommand prints usage", async () => {
    expect(await run("frobnicate")).toContain("Usage: /cron");
  });
});

describe("describeEntry and findEntry", () => {
  test("a line names kind, schedule, place, state and body", () => {
    const e = entry();
    const line = describeEntry(e);
    expect(line).toContain("task");
    expect(line).toContain("every 0 9 * * *");
    expect(line).toContain("discord:dm-1");
    expect(line).toContain("next 2026-11-20T09:00:00.000Z");
    expect(line).toContain("summarise the repo");
  });
  test("findEntry takes a full id or a prefix, and rejects empty string", () => {
    const e = entry();
    expect(findEntry(store, e.id)?.id).toBe(e.id);
    expect(findEntry(store, e.id.slice(0, 8))?.id).toBe(e.id);
    expect(findEntry(store, "")).toBeUndefined();
    expect(findEntry(store, "   ")).toBeUndefined();
    expect(findEntry(store, "zzz")).toBeUndefined();
  });

  test("resume recomputes next_at from now instead of firing immediately for a paused missed slot", async () => {
    let now = new Date("2026-11-20T08:00:00Z");
    const [, , control] = cronTools({
      store, timeZone: TZ, now: () => now, timeoutSeconds: 300, ownPlace: () => place, scheduler: { nudge: () => { nudges++; } },
    });
    const e = entry({ schedule: { kind: "cron", expr: "0 9 * * *" } }); // nextAt 09:00 on Nov 20
    await run(control, { id: e.id.slice(0, 8), action: "pause" });
    now = new Date("2026-11-20T12:00:00Z"); // 09:00 passed while paused
    await run(control, { id: e.id.slice(0, 8), action: "resume" });
    expect(store.get(e.id)?.nextAt?.toISOString()).toBe("2026-11-21T09:00:00.000Z");

    // Same via /cron resume
    await run(control, { id: e.id.slice(0, 8), action: "pause" });
    now = new Date("2026-11-21T12:00:00Z");
    const cmd = cronCommand({ store, timeZone: TZ, now: () => now, timeoutSeconds: 300, scheduler: { nudge: () => { nudges++; } } });
    await cmd.run({ place, out: {} as never, args: `resume ${e.id.slice(0, 8)}`, router: {} as never });
    expect(store.get(e.id)?.nextAt?.toISOString()).toBe("2026-11-22T09:00:00.000Z");
  });

  test("cron_add and /cron add refuse creating a task without a valid target place", async () => {
    const [add] = cronTools({
      store, timeZone: TZ, now: () => NOW, timeoutSeconds: 300, ownPlace: () => ({ platform: "" as never, key: "", title: "silent" }), scheduler: { nudge: () => {} },
    });
    const res = (await run(add, { name: "X", kind: "task", body: "x", schedule: "0 9 * * *" })) as { isError?: boolean; content: { text: string }[] };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("target place");

    const cmd = cronCommand({ store, timeZone: TZ, now: () => NOW, timeoutSeconds: 300, scheduler: { nudge: () => {} } });
    const silentPlace: Place = { platform: "cron", key: "", title: "silent" };
    const r = await cmd.run({ place: { ...silentPlace, platform: "" as never }, out: {} as never, args: "add 0 9 * * * hi", router: {} as never });
    expect(r).toContain("target place");
    expect(store.list()).toEqual([]);
  });
  test("silent place renders as (silent) and non-cron role is shown", () => {
    const e = entry({ place: SILENT_PLACE, role: "memory", upkeep: true });
    const line = describeEntry(e);
    expect(line).toContain("(silent)");
    expect(line).toContain("(memory)");
  });
});

describe("cron_edit", () => {
  const edit = () => cronTools(ctx()).find((t) => t.name === "cron_edit")!;

  test("updates schedule, body, and pre_grants while preserving kind, place, role, and upkeep", async () => {
    const e = entry({ place: SILENT_PLACE, role: "memory", upkeep: true, body: "old prompt" });
    const r = (await run(edit(), { id: e.id.slice(0, 8), schedule: "15 4 * * *", body: "new prompt", pre_grants: ["Bash(ls*)"] })) as { isError?: boolean; content: { text: string }[] };
    expect(r.isError).toBeUndefined();
    expect(r.content[0]!.text).toContain("Updated");
    expect(nudges).toBe(1);
    const updated = store.get(e.id)!;
    expect(updated.schedule).toEqual({ kind: "cron", expr: "15 4 * * *" });
    expect(updated.body).toBe("new prompt");
    expect(updated.preGrants).toEqual(["Bash(ls*)"]);
    expect(updated.place).toBe(SILENT_PLACE);
    expect(updated.role).toBe("memory");
    expect(updated.upkeep).toBe(true);
  });

  test("refuses invalid pre-grants or empty body without modifying the entry", async () => {
    const e = entry({ body: "keep me" });
    const badGrant = (await run(edit(), { id: e.id, pre_grants: ["Bash(*)"] })) as { isError?: boolean };
    expect(badGrant.isError).toBe(true);
    const emptyBody = (await run(edit(), { id: e.id, body: "   " })) as { isError?: boolean };
    expect(emptyBody.isError).toBe(true);
    expect(store.get(e.id)?.body).toBe("keep me");
  });

  test("renames, and refuses a blank name", async () => {
    const e = entry();
    await run(edit(), { id: e.id, name: "  Repo summary " });
    expect(store.get(e.id)?.name).toBe("Repo summary");
    const blank = (await run(edit(), { id: e.id, name: " " })) as { isError?: boolean };
    expect(blank.isError).toBe(true);
    expect(store.get(e.id)?.name).toBe("Repo summary");
  });
});

describe("the command is not in coreCommands", () => {
  test("/cron is registered separately, as the cron plan adds it", () => {
    const reg = new CommandRegistry();
    for (const c of coreCommands()) reg.register(c);
    expect(reg.match("/cron")).toBeNull();
    reg.register(cronCommand({ store, timeZone: TZ, now: () => NOW, timeoutSeconds: 300, scheduler: { nudge: () => {} } }));
    expect(reg.match("/cron")?.command.name).toBe("cron");
  });
});
