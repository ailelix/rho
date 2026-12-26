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
  const run = () => resolveRoles({ default: m("a/b"), smol: m("@plan"), plan: m("@smol") });
  expect(run).toThrow(ConfigError);
  expect(run).toThrow(/cycle.*smol.*plan/);
});

test("default must name a model: a role reference is refused in its model and its fallback", () => {
  const smol = m("c/d");
  expect(() => resolveRoles({ default: m("@smol"), smol })).toThrow(/roles\.default must name a model.*@smol/);
  expect(() => resolveRoles({ default: { model: "a/b", fallback: ["e/f", "@smol"] }, smol })).toThrow(/roles\.default must name a model.*@smol/);
});

test("unknown role reference is a ConfigError", () => {
  expect(() => resolveRoles({ default: m("a/b"), smol: m("@nope") })).toThrow(/roles.smol.*unknown role @nope/);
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

test("experimental.approval_decision: refuses missing roles.approval, @role in approval, and @approval elsewhere", () => {
  // 1. Missing roles.approval
  expect(() => resolveRoles({ default: m("a/b") }, { approvalDecision: true })).toThrow(/roles\.approval is required/);
  // 2. roles.approval is an @role reference (primary or fallback)
  expect(() => resolveRoles({ default: m("a/b"), approval: m("@default") }, { approvalDecision: true })).toThrow(/roles\.approval cannot use @role/);
  expect(() =>
    resolveRoles(
      { default: m("a/b"), approval: { model: "openrouter/typesafe/jev-1.14", fallback: ["@default"] } },
      { approvalDecision: true },
    ),
  ).toThrow(/roles\.approval cannot use @role/);
  // 3. Another role references @approval (primary or fallback)
  expect(() =>
    resolveRoles(
      { default: m("a/b"), approval: m("openrouter/typesafe/jev-1.14"), smol: m("@approval") },
      { approvalDecision: true },
    ),
  ).toThrow(/roles\.smol cannot reference @approval/);
  expect(() =>
    resolveRoles(
      {
        default: m("a/b"),
        approval: m("openrouter/typesafe/jev-1.14"),
        cron: { model: "a/b", fallback: ["@approval"] },
      },
      { approvalDecision: true },
    ),
  ).toThrow(/roles\.cron cannot reference @approval/);
  // Valid config succeeds with decision model primary + fallback
  const ok = resolveRoles(
    {
      default: m("a/b"),
      approval: { model: "openrouter/typesafe/jev-1.14", fallback: ["openrouter/cloudflare/clef-flash"] },
    },
    { approvalDecision: true },
  );
  expect(ok.get("approval")).toEqual({
    primary: { provider: "openrouter", model: "typesafe/jev-1.14" },
    fallback: [{ provider: "openrouter", model: "cloudflare/clef-flash" }],
  });
});
