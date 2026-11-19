import { test, expect } from "bun:test";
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
