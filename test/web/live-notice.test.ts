import { describe, expect, test } from "bun:test";
import { liveNotes } from "../../web/src/lib/live-notice.ts";

describe("liveNotes", () => {
  test("nothing to add for keys that apply everywhere at once", () => {
    expect(liveNotes(["runs.max_turns", "approval.mode", "log.level"])).toEqual([]);
  });

  test("model keys say open sessions keep their model", () => {
    expect(liveNotes(["roles.default"])).toEqual(["models"]);
    expect(liveNotes(["providers.myllm", "models.x/y"])).toEqual(["models"]);
  });

  test("memory nudge and idle-refresh keys say open sessions pick them up when reopened", () => {
    expect(liveNotes(["memory.nudge_every_turns"])).toEqual(["sessions"]);
    expect(liveNotes(["memory.idle_refresh_minutes"])).toEqual(["sessions"]);
  });

  test("goal keys say a running goal keeps its limits; several notes keep a fixed order", () => {
    expect(liveNotes(["goal.max_rounds", "roles.plan", "memory.nudge_every_minutes"])).toEqual(["models", "sessions", "goal"]);
  });
});
