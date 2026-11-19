import { expect, test } from "bun:test";
import { ProgressMessage } from "../src/platforms/discord/progress.ts";

function setup() {
  const log: string[] = [];
  let t = 0;
  const p = new ProgressMessage(
    async (text) => { log.push(`send ${text}`); return { edit: async (x) => { log.push(`edit ${x}`); }, delete: async () => { log.push("delete"); } }; },
    () => t,
  );
  return { log, p, at: (ms: number) => { t = ms; } };
}

test("sends first, then edits at most once per 3 s", async () => {
  const { log, p, at } = setup();
  await p.update("1/200: a"); at(1000);
  await p.update("2/200: b"); at(3000);
  await p.update("3/200: c"); at(5999);
  await p.update("4/200: d"); at(6000);
  await p.update("5/200: e");
  expect(log).toEqual(["send 1/200: a", "edit 3/200: c", "edit 5/200: e"]);
});

test("finish deletes only when ok and cleanup is on, and resets", async () => {
  const { log, p } = setup();
  await p.update("x");
  await p.finish(false, true);
  expect(log).toEqual(["send x"]);
  await p.update("z");
  await p.finish(true, true);
  expect(log).toEqual(["send x", "send z", "delete"]);
  await p.update("y");
  expect(log).toEqual(["send x", "send z", "delete", "send y"]);
});

test("finish keeps the message but forgets it when not deleting", async () => {
  const { log, p } = setup();
  await p.update("x");
  await p.finish(true, false);
  await p.update("y");
  expect(log).toEqual(["send x", "send y"]);
});
