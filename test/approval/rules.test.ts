import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCall, resolveToolPath, type ToolCall } from "../../src/approval/call.ts";
import { parseRule } from "../../src/config/rule-syntax.ts";
import { matchesCall, matchesPart, matchesPartStrict, matchesTool, RuleFile } from "../../src/approval/rules.ts";
import { ConfigError } from "../../src/config/load.ts";

const env = { workspace: "/w", home: "/home/o" };
const call = (tool: string, input: Record<string, unknown>): ToolCall => ({ tool, input });

describe("parseRule", () => {
  test("name and argument", () => {
    expect(parseRule("Bash(git push*)")).toEqual({ source: "Bash(git push*)", tool: "bash", arg: "git push*" });
    expect(parseRule("mcp__gmail__send")).toEqual({ source: "mcp__gmail__send", tool: "mcp__gmail__send" });
  });
  test("rejects bad rules", () => {
    expect(() => parseRule("Foo(x)")).toThrow(ConfigError);
    expect(() => parseRule("Foo(x)")).toThrow(/^Foo\(x\): only Bash, Read, Write, Edit, Ls, Grep and Find take an argument/);
    expect(() => parseRule("Bash(")).toThrow(ConfigError);
    expect(() => parseRule("")).toThrow(ConfigError);
  });
});

describe("matching", () => {
  test("Bash parts", () => {
    const r = parseRule("Bash(git status*)");
    expect(matchesPart(r, "git status", false)).toBe(true);
    expect(matchesPart(r, "git status -s", false)).toBe(true);
    expect(matchesPart(r, "git push", false)).toBe(false);
    expect(matchesPart(r, "timeout 5 git status", false)).toBe(true);
    expect(matchesPart(parseRule("Bash(echo*)"), "echo $(rm -rf x)", true)).toBe(false);
    expect(matchesPart(parseRule("Bash(echo*)"), "echo hi", false)).toBe(true);
    expect(matchesPart(parseRule("Bash"), "anything at all", false)).toBe(true);
    expect(matchesPart(parseRule("Read"), "anything", false)).toBe(false);
  });
  test("tool names", () => {
    expect(matchesTool(parseRule("mcp__gmail__*"), "mcp__gmail__send")).toBe(true);
    expect(matchesTool(parseRule("mcp__gmail__*"), "mcp__drive__list")).toBe(false);
    expect(matchesTool(parseRule("BASH"), "bash")).toBe(true);
    expect(matchesTool(parseRule("Write"), "edit")).toBe(true);
    expect(matchesTool(parseRule("Edit"), "write")).toBe(true);
    expect(matchesTool(parseRule("Read"), "write")).toBe(false);
  });
  test("path globs", () => {
    const w = parseRule("Write(/srv/**)");
    expect(matchesCall(w, call("write", { path: "/srv/a/b.txt" }), env)).toBe(true);
    expect(matchesCall(w, call("edit", { path: "/srv/x" }), env)).toBe(true);
    expect(matchesCall(w, call("write", { path: "/srv" }), env)).toBe(false);
    const n = parseRule("Write(~/notes/*)");
    expect(matchesCall(n, call("write", { path: "/home/o/notes/a.md" }), env)).toBe(true);
    expect(matchesCall(n, call("write", { path: "/home/o/notes/d/a.md" }), env)).toBe(false);
    expect(matchesCall(parseRule("Read(~/.ssh/**)"), call("read", { path: "~/.ssh/id_ed25519" }), env)).toBe(true);
    expect(matchesCall(parseRule("Read(docs/*)"), call("read", { path: "@docs/a.md" }), env)).toBe(true);
    expect(matchesCall(parseRule("Ls(/w)"), call("ls", {}), env)).toBe(true);
  });
  test("tool-only rules and mcp", () => {
    expect(matchesCall(parseRule("mcp__gmail__*"), call("mcp__gmail__send", { to: "x" }), env)).toBe(true);
    expect(matchesCall(parseRule("mcp__gmail__*"), call("mcp__drive__list", {}), env)).toBe(false);
    expect(matchesCall(parseRule("Read"), call("read", {}), env)).toBe(true);
    expect(matchesCall(parseRule("Read(/a/*)"), call("read", {}), env)).toBe(false);
  });
});

describe("call helpers", () => {
  test("resolveToolPath", () => {
    expect(resolveToolPath("@../x", env)).toBe("/x");
    expect(resolveToolPath("~/a", env)).toBe("/home/o/a");
    expect(resolveToolPath("a/b", env)).toBe("/w/a/b");
    expect(resolveToolPath("file:///home/o/.config/rho/.env", env)).toBe("/home/o/.config/rho/.env");
    expect(resolveToolPath("@file:///home/o/.config/rho/rules.toml", env)).toBe("/home/o/.config/rho/rules.toml");
    expect(resolveToolPath("file:///tmp/a/../b", env)).toBe("/tmp/b");
    expect(resolveToolPath("a\u00A0b/c\u202Fd", env)).toBe("/w/a b/c d");
  });
  test("describeCall", () => {
    expect(describeCall(call("bash", { command: "ls -l" }))).toBe("ls -l");
    expect(describeCall(call("write", { path: "/a", content: "x" }))).toBe("/a");
    const long = describeCall(call("bash", { command: "x".repeat(3000) }));
    expect(long.length).toBe(1000);
    expect(long.endsWith("…")).toBe(true);
    expect(describeCall(call("mcp__a__b", { k: 1 }))).toBe('{"k":1}');
  });
});

describe("RuleFile", () => {
  let dir: string;
  let file: string;
  const warnings: string[] = [];
  const logger = { debug() {}, info() {}, error() {}, warn: (m: string) => void warnings.push(m), setLevel() {} };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rho-rules-"));
    file = join(dir, "rules.toml");
    warnings.length = 0;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("a missing file gives empty sets", () => {
    const f = new RuleFile(file, logger);
    f.load();
    expect(f.rules()).toEqual({ allow: [], ask: [], deny: [] });
  });
  test("append dedupes and writes the header", () => {
    const f = new RuleFile(file, logger);
    f.load();
    f.append(["Bash(git push*)"]);
    f.append(["Bash(git push*)"]);
    const text = readFileSync(file, "utf8");
    expect(text.startsWith('# Approval rules saved by rho ("Always allow"). rho rewrites this file; put commented rules in config.toml.\n')).toBe(true);
    expect(text.match(/git push/g)?.length).toBe(1);
    expect(f.rules().allow.map((r) => r.source)).toEqual(["Bash(git push*)"]);
    const again = new RuleFile(file, logger);
    again.load();
    expect(again.rules().allow.length).toBe(1);
  });
  test("an outside edit is never read mid-run, even with a new mtime", () => {
    const f = new RuleFile(file, logger);
    f.load();
    f.append(["Read"]);
    writeFileSync(file, 'allow = ["Bash(*)"]\ndeny = ["Bash(rm*)"]\n');
    const future = new Date(Date.now() + 10_000);
    utimesSync(file, future, future);
    expect(f.rules().allow.map((r) => r.source)).toEqual(["Read"]);
    expect(f.rules().deny).toEqual([]);
    writeFileSync(file, "allow = [");
    utimesSync(file, new Date(Date.now() + 20_000), new Date(Date.now() + 20_000));
    expect(f.rules().allow.map((r) => r.source)).toEqual(["Read"]);
    expect(warnings).toEqual([]);
  });
  test("append refuses to overwrite a bad hand edit", () => {
    const f = new RuleFile(file, logger);
    f.load();
    f.append(["Read"]);
    writeFileSync(file, "allow = [");
    expect(() => f.append(["Bash(ls*)"])).toThrow(ConfigError);
    expect(() => f.append(["Bash(ls*)"])).toThrow(/^rules\.toml has errors; fix it before rho can save rules: rules\.toml: /);
    expect(readFileSync(file, "utf8")).toBe("allow = [");
  });
  test("a hand edit applies after a restart", () => {
    writeFileSync(file, 'deny = ["Bash(rm*)"]\n');
    const f = new RuleFile(file, logger);
    f.load();
    expect(f.rules().deny.map((r) => r.source)).toEqual(["Bash(rm*)"]);
  });
  test("startup warns once naming allow rules rho did not save", () => {
    const saved: string[] = ["Bash(git status*)"];
    const store = { list: () => saved, add: (r: string[]) => void saved.push(...r) };
    writeFileSync(file, 'allow = ["Bash(git status*)", "Bash(curl*)", "Write(/**)"]\n');
    const f = new RuleFile(file, logger, store);
    f.load();
    expect(warnings).toEqual([
      "rules.toml has allow rules rho did not save: Bash(curl*), Write(/**); they apply, but check they are yours",
    ]);
    expect(f.rules().allow.map((r) => r.source)).toContain("Bash(curl*)");
  });
  test("rules rho saved are recorded and not announced after a restart", () => {
    const saved: string[] = [];
    const store = { list: () => saved, add: (r: string[]) => void saved.push(...r) };
    const f = new RuleFile(file, logger, store);
    f.load();
    f.append(["Bash(git push*)"]);
    expect(saved).toEqual(["Bash(git push*)"]);
    new RuleFile(file, logger, store).load();
    expect(warnings).toEqual([]);
  });
  test("an append that takes in a hand edit announces it", () => {
    const saved: string[] = [];
    const store = { list: () => saved, add: (r: string[]) => void saved.push(...r) };
    const f = new RuleFile(file, logger, store);
    f.load();
    writeFileSync(file, 'allow = ["Bash(curl*)"]\n');
    f.append(["Bash(ls*)"]);
    expect(warnings).toEqual(["rules.toml has allow rules rho did not save: Bash(curl*); they apply, but check they are yours"]);
  });
  test("load throws ConfigError on a bad file", () => {
    writeFileSync(file, "allow = [");
    expect(() => new RuleFile(file, logger).load()).toThrow(ConfigError);
    expect(() => new RuleFile(file, logger).load()).toThrow(/^rules\.toml:/);
    writeFileSync(file, 'allow = ["Foo(x)"]\n');
    expect(() => new RuleFile(file, logger).load()).toThrow(/^rules\.toml: /);
  });
  test("removeAllow removes by exact rule text even when disk order differs from in-memory order", () => {
    const f = new RuleFile(file, logger);
    f.load();
    f.append(["Bash(ls*)", "Read(docs/**)"]);
    // Simulate hand edit reordering rules on disk so an index would hit the wrong rule
    writeFileSync(file, 'allow = ["Read(docs/**)", "Bash(ls*)"]\n');
    expect(f.removeAllow("Bash(ls*)")).toBe(true);
    expect(f.rules().allow.map((r) => r.source)).toEqual(["Read(docs/**)"]);
    expect(f.removeAllow("Bash(missing*)")).toBe(false);
  });
});

describe("deny and ask matching", () => {
  const r = parseRule("Bash(git push*)");
  test("matches through a substitution, where an allow rule does not", () => {
    expect(matchesPart(r, "git push origin $(git branch --show-current)", true)).toBe(false);
    expect(matchesPartStrict(r, "git push origin $(git branch --show-current)")).toBe(true);
    expect(matchesPartStrict(r, "git push origin main")).toBe(true);
    expect(matchesPartStrict(r, "git status")).toBe(false);
  });
  test("sees through sudo, command, exec, builtin, a backslash and an absolute path", () => {
    for (const p of ["sudo git push", "sudo -u root git push", "command git push", "exec git push", "builtin git push", "\\git push", "/usr/bin/git push"]) {
      expect(matchesPartStrict(r, p)).toBe(true);
      expect(matchesPart(r, p, false)).toBe(false);
    }
    expect(matchesPartStrict(parseRule("Bash(curl*)"), "/usr/bin/curl https://x")).toBe(true);
  });
  test("a rule with no argument and a non-Bash rule", () => {
    expect(matchesPartStrict(parseRule("Bash"), "anything")).toBe(true);
    expect(matchesPartStrict(parseRule("Read"), "anything")).toBe(false);
  });
});
