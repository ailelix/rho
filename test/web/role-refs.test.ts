import { expect, test } from "bun:test";
import { defaultRoleRef } from "../../web/src/lib/role-refs.ts";

test("finds a role reference in the default role's model or fallback chain", () => {
  expect(defaultRoleRef([{ name: "default", model: " @smol ", fallback: "" }])).toBe("@smol");
  expect(defaultRoleRef([{ name: "default", model: "a/b", fallback: "c/d, @plan" }])).toBe("@plan");
});

test("model names pass, and other roles may reference roles", () => {
  expect(defaultRoleRef([
    { name: "default", model: "a/b:high", fallback: "c/@d" },
    { name: "smol", model: "@default", fallback: "@plan" },
  ])).toBeUndefined();
  expect(defaultRoleRef([])).toBeUndefined();
});
