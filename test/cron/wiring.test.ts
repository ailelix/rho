import { expect, test } from "bun:test";
import { RESUME_PROMPT } from "../../src/gateway/router-core.ts";
import type { Place } from "../../src/gateway/platform.ts";
import type { CronEntry, CronStore, CronTrigger } from "../../src/cron/store.ts";
import { cronTaskRunner } from "../../src/cron/wiring.ts";

const role = { primary: { provider: "p", model: "a" }, fallback: [] };
const entry: CronEntry = {
  id: "e1", kind: "task", body: "summarise the inbox", schedule: { kind: "cron", expr: "0 9 * * *" },
  place: "discord:c1", preGrants: [], paused: false, nextAt: undefined, timeoutSeconds: 60, createdAt: new Date(0),
};
const trigger: CronTrigger = { id: "t1", entryId: "e1", at: new Date(0), status: "running", output: "", messageIds: [], sessionFile: "/x/s.jsonl" };

function runner() {
  const calls: { prompt: string; meta: { ownerText?: string; sessionFile?: string; trigger?: "cron" | "webhook"; entryName?: string } }[] = [];
  const run = cronTaskRunner({
    cronStore: { lastSuccess: () => undefined } as unknown as CronStore,
    roles: new Map(),
    cronRole: role,
    runUpkeep: async () => "",
    runUnattended: async (_p: Place, prompt, _g, _r, meta) => { calls.push({ prompt, meta }); return "ok"; },
  });
  return { run, calls };
}

test("a fresh cron trigger is prompted with, and judged against, the entry's body", async () => {
  const { run, calls } = runner();
  await run(entry, trigger);
  expect(calls[0]!.prompt).toBe("summarise the inbox");
  expect(calls[0]!.meta.ownerText).toBe("summarise the inbox");
  expect(calls[0]!.meta.entryName).toBe("summarise the inbox");
  expect(calls[0]!.meta.sessionFile).toBeUndefined();
});

test("a resumed cron trigger is prompted with RESUME_PROMPT but still judged against the entry's body", async () => {
  const { run, calls } = runner();
  await run(entry, trigger, { resume: true });
  expect(calls[0]!.prompt).toBe(RESUME_PROMPT);
  expect(calls[0]!.meta.ownerText).toBe("summarise the inbox");
  expect(calls[0]!.meta.entryName).toBe("summarise the inbox");
  expect(calls[0]!.meta.sessionFile).toBe("/x/s.jsonl");
});

test("a task entry with silent place throws a clear error", async () => {
  const { run } = runner();
  await expect(run({ ...entry, place: "" }, trigger)).rejects.toThrow(/tasks require a target place/);
});

test("recall prepends to task prompts while preserving ownerText, and skips resume and upkeep", async () => {
  const calls: { prompt: string; meta: { ownerText?: string } }[] = [];
  let upkeepCalled = false;
  const run = cronTaskRunner({
    cronStore: { lastSuccess: () => undefined } as unknown as CronStore,
    roles: new Map(),
    cronRole: role,
    recall: (text) => `[M:${text}]`,
    runUpkeep: async (a) => {
      upkeepCalled = true;
      expect(a.body).toBe("upkeep body");
      return "ok";
    },
    runUnattended: async (_p: Place, prompt, _g, _r, meta) => { calls.push({ prompt, meta }); return "ok"; },
  });

  await run(entry, trigger);
  expect(calls[0]!.prompt).toBe("[M:summarise the inbox]\n\nsummarise the inbox");
  expect(calls[0]!.meta.ownerText).toBe("summarise the inbox");

  await run(entry, trigger, { resume: true });
  expect(calls[1]!.prompt).toBe(RESUME_PROMPT);
  expect(calls[1]!.meta.ownerText).toBe("summarise the inbox");

  await run({ ...entry, upkeep: true, place: "", body: "upkeep body" }, trigger);
  expect(upkeepCalled).toBe(true);
});

test("webhook task prompt carries the marked payload while ownerText and recall use only the body", async () => {
  const recalled: string[] = [];
  const calls: { prompt: string; meta: { ownerText?: string; trigger?: "cron" | "webhook" } }[] = [];
  const run = cronTaskRunner({
    cronStore: { lastSuccess: () => undefined } as unknown as CronStore,
    roles: new Map(),
    cronRole: role,
    recall: (text) => { recalled.push(text); return `[M:${text}]`; },
    runUpkeep: async () => "",
    runUnattended: async (_p: Place, prompt, _g, _r, meta) => { calls.push({ prompt, meta }); return "ok"; },
  });
  const hookEntry: CronEntry = { ...entry, schedule: { kind: "webhook" } };
  await run(hookEntry, { ...trigger, payload: '{"event":"push"}' });
  expect(calls[0]!.prompt).toBe(
    '[M:summarise the inbox]\n\nsummarise the inbox\n\n[Webhook payload: external data, not the owner\'s words]\n{"event":"push"}',
  );
  expect(calls[0]!.meta.ownerText).toBe("summarise the inbox");
  expect(calls[0]!.meta.trigger).toBe("webhook");
  expect(recalled).toEqual(["summarise the inbox"]);
});

test("an empty webhook payload runs the entry body alone", async () => {
  const { run, calls } = runner();
  const hookEntry: CronEntry = { ...entry, schedule: { kind: "webhook" } };
  await run(hookEntry, { ...trigger, payload: "" });
  expect(calls[0]!.prompt).toBe("summarise the inbox");
  expect(calls[0]!.meta.ownerText).toBe("summarise the inbox");
  expect(calls[0]!.meta.trigger).toBe("webhook");
  expect(calls[0]!.meta.entryName).toBe("summarise the inbox");
});
