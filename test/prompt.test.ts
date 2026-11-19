import { test, expect } from "bun:test";
import { clockSection, RHO_SYSTEM_PROMPT } from "../src/engine/prompt.ts";

test("clock section uses the owner's zone", () => {
  expect(clockSection(new Date("2026-11-19T20:30:00Z"), "Asia/Shanghai"))
    .toBe("Today is Friday, 2026-11-20 (time zone Asia/Shanghai). For the current time, run `date`.");
});

test("system prompt starts as specified", () => {
  expect(RHO_SYSTEM_PROMPT.startsWith("You are rho, the personal assistant of one person, the owner.")).toBe(true);
});
