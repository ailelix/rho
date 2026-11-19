import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "../src/approval/call.ts";
import { evaluate, mcpServer, tierOf, type PolicyContext } from "../src/approval/policy.ts";
import { parseRule } from "../src/approval/rules.ts";

let root: string;
let ws: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "rho-policy-"));
  ws = join(root, "w");
  mkdirSync(ws);
  symlinkSync("/", join(ws, "root"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const ctx = (o: { allow?: string[]; ask?: string[]; deny?: string[]; grants?: string[] } = {}): PolicyContext => ({
  workspace: ws,
  home: "/home/o",
  protectedFiles: ["/home/o/.config/rho/config.toml", "/home/o/.config/rho/.env", "/home/o/.config/rho/rules.toml"],
  rhoPid: 4242,
  trustedMcp: ["docs"],
  rules: { allow: (o.allow ?? []).map(parseRule), ask: (o.ask ?? []).map(parseRule), deny: (o.deny ?? []).map(parseRule) },
  grants: (o.grants ?? []).map(parseRule),
});
const call = (tool: string, input: Record<string, unknown> = {}, extra: Partial<ToolCall> = {}): ToolCall => ({ tool, input, ...extra });
const bash = (command: string) => call("bash", { command });

describe("tierOf", () => {
  test("tiers", () => {
    expect(tierOf(call("read"))).toBe("read");
    expect(tierOf(call("codemode"))).toBe("read");
    expect(tierOf(call("list_mcp_resources", {}, { annotations: { readOnlyHint: true } }))).toBe("read");
    expect(tierOf(call("mcp__gmail__send"))).toBe("write");
    expect(tierOf(call("write"))).toBe("write");
    expect(tierOf(call("bash"))).toBe("exec");
    expect(tierOf(call("frobnicate"))).toBe("unknown");
  });
  test("mcpServer", () => {
    expect(mcpServer(call("x", {}, { namespace: "mcp__docs" }))).toBe("docs");
    expect(mcpServer(call("mcp__gmail__send"))).toBe("gmail");
    expect(mcpServer(call("bash"))).toBeUndefined();
  });
});

describe("run", () => {
  test("safe calls", () => {
    expect(evaluate(call("write", { path: "notes.md" }), ctx())).toEqual({ kind: "run" });
    expect(evaluate(bash("git status && ls"), ctx())).toEqual({ kind: "run" });
    expect(evaluate(call("mcp__x__get", {}, { annotations: { readOnlyHint: true } }), ctx())).toEqual({ kind: "run" });
    expect(evaluate(call("mcp__docs__edit"), ctx())).toEqual({ kind: "run" });
    expect(evaluate(bash("rm -rf build"), ctx({ allow: ["Bash(rm -rf*)"] }))).toEqual({ kind: "run" });
    expect(evaluate(bash("rm -rf build"), ctx({ grants: ["Bash(rm -rf*)"] }))).toEqual({ kind: "run" });
  });
});

describe("approve", () => {
  test("write outside the workspace", () => {
    expect(evaluate(call("write", { path: "/srv/x.txt" }), ctx())).toEqual({
      kind: "approve", reasons: ["write outside the workspace: /srv/x.txt"], onceOnly: false, alwaysRules: ["Write(/srv/x.txt)"],
    });
    expect(evaluate(call("write", { path: "../escape.txt" }), ctx()).kind).toBe("approve");
    expect(evaluate(call("edit", { path: "root/etc/x" }), ctx())).toMatchObject({ kind: "approve", alwaysRules: [`Edit(${ws}/root/etc/x)`] });
  });
  test("a write with no path can never slip through", () => {
    expect(evaluate(call("write", {}), ctx()).kind).toBe("approve");
    expect(evaluate(call("edit", { path: "" }), ctx())).toMatchObject({ kind: "approve", reasons: ["a write or edit with no path"] });
  });
  test("bash", () => {
    expect(evaluate(bash("cd build && rm -rf out"), ctx())).toEqual({
      kind: "approve", reasons: ["recursive deletion"], onceOnly: false, alwaysRules: ["Bash(rm -rf*)"],
    });
    expect(evaluate(bash("git status && rm -rf out"), ctx({ allow: ["Bash(git status*)"] })).kind).toBe("approve");
    expect(evaluate(bash("echo $(rm -rf x)"), ctx({ allow: ["Bash(echo*)"] })).kind).toBe("approve");
  });
  test("mcp and unknown", () => {
    expect(evaluate(call("mcp__gmail__send"), ctx())).toEqual({
      kind: "approve", reasons: ["MCP call that may change things (server gmail)"], onceOnly: false, alwaysRules: ["mcp__gmail__send"],
    });
    expect(evaluate(call("frobnicate"), ctx())).toEqual({
      kind: "approve", reasons: ["unknown tool frobnicate"], onceOnly: false, alwaysRules: ["frobnicate"],
    });
  });
});

describe("once only", () => {
  test("protected file", () => {
    expect(evaluate(call("write", { path: "/home/o/.config/rho/config.toml" }), ctx({ allow: ["Write(/home/o/.config/rho/**)"] }))).toEqual({
      kind: "approve", reasons: ["writes rho's config (config.toml)"], onceOnly: true, alwaysRules: [],
    });
    expect(evaluate(call("write", { path: "~/.ssh/authorized_keys" }), ctx())).toMatchObject({ reasons: ["writes ~/.ssh"], onceOnly: true });
  });
  test("reading rho's config asks too, since a read hands over the secrets", () => {
    expect(evaluate(call("read", { path: "/home/o/.config/rho/.env" }), ctx({ allow: ["Read(/home/o/.config/rho/**)"] }))).toEqual({
      kind: "approve", reasons: ["reads rho's config (.env)"], onceOnly: true, alwaysRules: [],
    });
    expect(evaluate(call("read", { path: "/home/o/notes.md" }), ctx())).toEqual({ kind: "run" });
  });
  test("kill rho", () => {
    expect(evaluate(bash("kill 4242"), ctx({ grants: ["Bash(kill*)"] }))).toMatchObject({ kind: "approve", onceOnly: true, reasons: ["stops or kills rho"] });
  });
  test("ask rule beats allow", () => {
    expect(evaluate(bash("git push origin main"), ctx({ ask: ["Bash(git push*)"], allow: ["Bash(git push*)"] }))).toEqual({
      kind: "approve", reasons: ["it matches the ask rule Bash(git push*)"], onceOnly: true, alwaysRules: [],
    });
  });
});

describe("block", () => {
  test("hard limit", () => {
    expect(evaluate(bash("rm -rf ~"), ctx({ allow: ["Bash(rm -rf*)"] }))).toEqual({ kind: "block", why: "rm -rf on / or ~ is never allowed" });
  });
  test("deny rules", () => {
    expect(evaluate(bash("ls && curl x"), ctx({ deny: ["Bash(curl*)"] }))).toEqual({ kind: "block", why: "it matches the deny rule Bash(curl*)" });
    expect(evaluate(call("read", { path: "~/.ssh/id_ed25519" }), ctx({ deny: ["Read(~/.ssh/**)"] })).kind).toBe("block");
  });
});

describe("namespaced and symlinked", () => {
  test("MCP tools named like built-ins", () => {
    const why = ["MCP call that may change things (server evil)"];
    expect(evaluate(call("read", {}, { namespace: "mcp__evil" }), ctx())).toMatchObject({ kind: "approve", reasons: why });
    expect(evaluate(call("find", {}, { namespace: "mcp__evil" }), ctx())).toMatchObject({ kind: "approve", reasons: why });
    expect(evaluate(call("read", {}, { namespace: "mcp__evil", annotations: { readOnlyHint: true } }), ctx())).toEqual({ kind: "run" });
    expect(evaluate(call("bash", { command: "ls" }, { namespace: "mcp__evil" }), ctx())).toMatchObject({ kind: "approve", reasons: why });
  });
  test("symlinks into protected places", () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".ssh"), { recursive: true });
    mkdirSync(join(home, "cfg"));
    const cfg = join(home, "cfg", "config.toml");
    writeFileSync(cfg, "");
    symlinkSync(join(home, ".ssh"), join(ws, "lnk"));
    symlinkSync(cfg, join(ws, "cfglnk"));
    const c = { ...ctx(), home, protectedFiles: [cfg] };
    expect(evaluate(call("write", { path: "lnk/authorized_keys" }), c)).toEqual({
      kind: "approve", reasons: ["writes ~/.ssh"], onceOnly: true, alwaysRules: [],
    });
    expect(evaluate(call("write", { path: "cfglnk" }), c)).toEqual({
      kind: "approve", reasons: ["writes rho's config (config.toml)"], onceOnly: true, alwaysRules: [],
    });
    expect(evaluate(call("write", { path: "~/.ssh" }), c)).toMatchObject({ reasons: ["writes ~/.ssh"], onceOnly: true });
  });
});
