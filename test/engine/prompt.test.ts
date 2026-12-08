import { test, expect } from "bun:test";
import { clockSection, RHO_SYSTEM_PROMPT } from "../../src/engine/prompt.ts";

test("clock section uses the owner's zone", () => {
  expect(clockSection(new Date("2026-11-19T20:30:00Z"), "Asia/Shanghai"))
    .toBe("Today is Friday, 2026-11-20 (time zone Asia/Shanghai). For the current time, run `date`.");
});

test("system prompt starts as specified", () => {
  expect(RHO_SYSTEM_PROMPT.startsWith("You are rho, the personal assistant of one person, the user.")).toBe(true);
  expect(RHO_SYSTEM_PROMPT).toContain("Your workspace (the current working directory) is where you work.");
  expect(RHO_SYSTEM_PROMPT).toContain("Do not explore rho's own config, data, or agent directories");
  expect(RHO_SYSTEM_PROMPT).toContain("Delegate independent, context-heavy, or specialized work to subagents");
  expect(RHO_SYSTEM_PROMPT).toContain("Use update_plan for non-trivial work with multiple dependent steps.");
});

test("rho reaches for existing skills, tools and MCP servers before improvising", () => {
  // 2026-12-08: some models ignored rho's tools and did things their own way (scripts, curl, shell).
  expect(RHO_SYSTEM_PROMPT).toContain("Use what already exists before improvising");
  expect(RHO_SYSTEM_PROMPT).toContain("a skill whose description matches");
  expect(RHO_SYSTEM_PROMPT).toContain("tool_search");
  expect(RHO_SYSTEM_PROMPT).toContain("say why");
});
