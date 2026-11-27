import { test, expect } from "bun:test";
import { KNOWN_ROLES, resolveRoles } from "../../src/models/roles.ts";
import { ConfigError } from "../../src/config/load.ts";

const m = (model: string) => ({ model, fallback: [] as string[] });
const ab = { provider: "a", model: "b" };

test("unset roles fall back to @default", () => {
  const r = resolveRoles({ default: m("a/b") });
  for (const name of KNOWN_ROLES) {
    if (name === "reflect") expect(r.get(name)).toBeNull();
    else expect(r.get(name)?.primary).toEqual(ab);
  }
});

test("@ references follow, fallbacks resolve too", () => {
  // the brief used the custom name "research"; custom roles are rejected, so "cron" stands in
  const r = resolveRoles({
    default: m("a/b"),
    smol: m("c/d"),
    compact: m("@smol"),
    cron: { model: "e/f:high", fallback: ["@default"] },
  });
  expect(r.get("compact")?.primary).toEqual({ provider: "c", model: "d" });
  expect(r.get("cron")?.primary).toEqual({ provider: "e", model: "f", level: "high" });
  expect(r.get("cron")?.fallback).toEqual([ab]);
});

test("a cycle is a ConfigError naming the roles", () => {
  // "x" is not a known role, so the cycle is built from known names
  const run = () => resolveRoles({ default: m("@smol"), smol: m("@default") });
  expect(run).toThrow(ConfigError);
  expect(run).toThrow(/cycle.*default.*smol|smol.*default/);
});

test("unknown role reference is a ConfigError", () => {
  expect(() => resolveRoles({ default: m("@nope") })).toThrow(/roles.default.*@nope/);
});

test("missing default is a ConfigError", () => {
  expect(() => resolveRoles({})).toThrow(ConfigError);
  expect(() => resolveRoles({})).toThrow(/roles.default/);
});

test("custom role names are rejected", () => {
  expect(() => resolveRoles({ research: m("a/b"), default: m("a/b") })).toThrow(/roles.research.*unknown role/);
});

test("unset roles inherit default's fallback", () => {
  const r = resolveRoles({ default: { model: "a/b", fallback: ["c/d"] } });
  expect(r.get("title")?.fallback).toEqual([{ provider: "c", model: "d" }]);
});

test("a role that is @x carries x's fallback", () => {
  const r = resolveRoles({ default: m("a/b"), smol: { model: "c/d", fallback: ["e/f"] }, compact: m("@smol") });
  expect(r.get("compact")?.primary).toEqual({ provider: "c", model: "d" });
  expect(r.get("compact")?.fallback).toEqual(r.get("smol")?.fallback);
});

test("an @x fallback entry expands to x's primary then x's fallback", () => {
  const r = resolveRoles({
    default: m("a/b"),
    smol: { model: "c/d", fallback: ["e/f"] },
    cron: { model: "g/h", fallback: ["@smol", "i/j"] },
  });
  expect(r.get("cron")?.fallback).toEqual([
    { provider: "c", model: "d" },
    { provider: "e", model: "f" },
    { provider: "i", model: "j" },
  ]);
});

test("a bad model ref names the role", () => {
  expect(() => resolveRoles({ default: m("a/b"), smol: m("gpt-6") })).toThrow(/roles\.smol: .*gpt-6.*provider/);
});
