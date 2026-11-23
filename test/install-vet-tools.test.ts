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

const run = async (name: string, args: object) => {
  const t = vetTools(staging).find((x) => x.name === name)!;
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
  expect((await run("find", { pattern: "\\.sh$" })).text).toBe("sub/a.sh");
  // A walk never follows the links, so the secret is not found through them.
  expect((await run("grep", { pattern: "hunter2" })).text).toBe("no matches");
});
