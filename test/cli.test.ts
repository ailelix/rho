import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildProgram } from "../src/main.ts";

test("--version prints the package version", async () => {
  const out: string[] = [];
  const p = buildProgram().exitOverride().configureOutput({ writeOut: (s) => out.push(s) });
  await expect(p.parseAsync(["--version"], { from: "user" })).rejects.toThrow();
  expect(out.join("")).toContain("0.1.0");
});

test("completion zsh prints a completion script for rho", async () => {
  const out: string[] = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  (process.stdout as any).write = (s: string) => (out.push(String(s)), true);
  console.log = (...a: unknown[]) => { out.push(a.join(" ") + "\n"); };
  try { await buildProgram().parseAsync(["completion", "zsh"], { from: "user" }); }
  finally { (process.stdout as any).write = origWrite; console.log = origLog; }
  expect(out.join("")).toContain("rho");
});

test("rho tui is a registered command with its own log level", () => {
  const tui = buildProgram().commands.find((c) => c.name() === "tui");
  expect(tui).toBeDefined();
  expect(tui!.options.map((o) => o.long)).toContain("--log-level");
  expect(tui!.description()).toContain("terminal");
});

test("only the tui app imports OpenTUI, and main.ts reaches it lazily", () => {
  const files = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(".")];
  const importing = files.filter((f) => /@opentui/.test(readFileSync(f, "utf8")));
  expect(importing).toEqual([join("src", "tui", "app.tsx")]);
  const main = readFileSync(join("src", "main.ts"), "utf8");
  expect(main).not.toMatch(/^\s*import[^;]*@opentui/m);
});

test("rho setup is registered, with a non-interactive --yes", () => {
  const setup = buildProgram().commands.find((c) => c.name() === "setup");
  expect(setup).toBeDefined();
  expect(setup!.options.map((o) => o.long)).toContain("--yes");
  expect(setup!.description()).toContain("set up rho");
});

test("only src/setup/clack.ts imports @clack/prompts", () => {
  const files = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(".")];
  const importing = files.filter((f) => /@clack\/prompts/.test(readFileSync(f, "utf8")));
  expect(importing).toEqual([join("src", "setup", "clack.ts")]);
});
