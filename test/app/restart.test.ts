import { describe, expect, test } from "bun:test";
import { restartServe } from "../../src/app/restart.ts";

describe("restartServe", () => {
  test("when RHO_RESTART=exit (container supervisor), drains and exits cleanly without spawning a child", async () => {
    const events: string[] = [];
    let exitedWith: number | undefined;

    await restartServe({
      env: { RHO_RESTART: "exit" },
      stopCron: async () => { events.push("stopCron"); },
      drain: async () => { events.push("drain"); },
      stopAll: async () => { events.push("stopAll"); },
      releaseLock: () => { events.push("releaseLock"); },
      exit: ((code: number) => { exitedWith = code; events.push("exit"); }) as never,
    });

    expect(events).toEqual(["stopCron", "drain", "stopAll", "releaseLock", "exit"]);
    expect(exitedWith).toBe(0);
  });
});
