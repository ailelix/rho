import { execSync } from "node:child_process";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { vetTools } from "../src/install/vet-tools.ts";

let base: string;
let staging: string;
let outside: string;
beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "rho-vet-"));
  staging = join(base, "staging");
  outside = join(base, "secret.txt");
  mkdirSync(join(staging, "sub"), { recursive: true });
  writeFileSync(join(staging, "SKILL.md"), "name: x\nhello world\n");
  writeFileSync(join(staging, "sub", "a.sh"), "echo hello\n");
  writeFileSync(outside, "hunter2");
  // A link made after staging, pointing out.
  symlinkSync(outside, join(staging, "link"));
  symlinkSync(base, join(staging, "dirlink"));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

const run = async (name: string, args: object, maxSteps?: number) => {
  const t = vetTools(staging, maxSteps).find((x) => x.name === name)!;
  const r = await t.execute("id", args as never, undefined, undefined, undefined as never);
  return { text: r.content.map((p) => ("text" in p ? p.text : "")).join(""), error: (r as { isError?: boolean }).isError === true };
};

test("the vetting tools are exactly read, ls, grep and find", () => {
  expect(vetTools(staging).map((t) => t.name)).toEqual(["read", "ls", "grep", "find"]);
});

test("the vetting tools refuse paths outside staging", async () => {
  const paths = ["../secret.txt", join(homedir(), ".ssh", "id_rsa"), "~/.ssh/id_rsa", "link", "dirlink/secret.txt", base];
  for (const name of ["read", "ls", "grep", "find"]) {
    for (const path of paths) {
      const r = await run(name, name === "grep" || name === "find" ? { pattern: "x", path } : { path });
      expect(r.error).toBe(true);
      expect(r.text).toContain("outside the staging directory");
    }
  }
});

test("they read inside staging", async () => {
  expect((await run("read", { path: "SKILL.md" })).text).toContain("hello world");
  expect((await run("ls", {})).text.split("\n")).toEqual(expect.arrayContaining(["SKILL.md", "sub/"]));
  expect((await run("grep", { pattern: "hello" })).text).toContain("sub/a.sh:1:echo hello");
  expect((await run("find", { pattern: "*.sh" })).text).toBe("sub/a.sh");
  // A walk never follows the links, so the secret is not found through them.
  expect((await run("grep", { pattern: "hunter2" })).text).toBe("no matches");
});

test("grep matches literally and a pattern that would backtrack returns at once", async () => {
  writeFileSync(join(staging, "evil.txt"), `${"a".repeat(60)}!\n(a+)+$ and Hello\n`);
  const t0 = Date.now();
  const r = await run("grep", { pattern: "(a+)+$", path: "evil.txt" });
  expect(Date.now() - t0).toBeLessThan(500);
  expect(r.text).toBe("evil.txt:2:(a+)+$ and Hello");
  expect((await run("grep", { pattern: "hello", path: "evil.txt" })).text).toBe("no matches");
  expect((await run("grep", { pattern: "hello", ignoreCase: true, path: "evil.txt" })).text).toBe("evil.txt:2:(a+)+$ and Hello");
});

test("find matches a glob of * and ? only, in linear time", async () => {
  expect((await run("find", { pattern: "?.sh" })).text).toBe("sub/a.sh");
  expect((await run("find", { pattern: "a.*" })).text).toBe("sub/a.sh");
  expect((await run("find", { pattern: "b.sh" })).text).toBe("no matches");
  expect((await run("find", { pattern: "(a+)+$" })).text).toBe("no matches");
  writeFileSync(join(staging, "x".repeat(100)), "");
  const t0 = Date.now();
  await run("find", { pattern: `${"*x".repeat(30)}y` });
  expect(Date.now() - t0).toBeLessThan(500);
});

test("read is bounded and a FIFO is never opened blocking", async () => {
  writeFileSync(join(staging, "big.txt"), "z".repeat(500_000));
  const r = await run("read", { path: "big.txt" });
  expect(r.text.length).toBeLessThan(201_000);
  expect(r.text).toContain("[cut at 200000 bytes]");
  execSync(`mkfifo ${JSON.stringify(join(staging, "pipe"))}`);
  expect((await run("grep", { pattern: "x", path: "pipe" })).error).toBe(true);
  expect((await run("read", { path: "pipe" })).error).toBe(true);
});

test("find stays fast on thousands of long paths with a worst-case pattern, and its budget ends a search", async () => {
  // Paths ~3200 characters long: 16 levels of 200-character directories, 3000 empty files in the last.
  let dir = join(staging, "deep");
  mkdirSync(dir);
  for (let i = 0; i < 16; i++) { dir = join(dir, String.fromCharCode(97 + i).repeat(200)); mkdirSync(dir); }
  for (let i = 0; i < 3000; i++) writeFileSync(join(dir, `${"a".repeat(200)}${i}`), "");
  for (const pattern of ["*" + "?".repeat(200) + "b", "*" + "a".repeat(200) + "b"]) {
    const t0 = Date.now();
    const r = await run("find", { pattern });
    expect(Date.now() - t0).toBeLessThan(500);
    expect(r.text === "no matches" || r.text === "search too large; narrow the pattern or the path").toBe(true);
  }
  expect((await run("find", { pattern: "*" + "?".repeat(200) + "b" }, 1000)).text).toBe("search too large; narrow the pattern or the path");
  expect((await run("find", { pattern: "x".repeat(256) })).text).toContain("longer than 255");
});
