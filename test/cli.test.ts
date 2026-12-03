import { describe, test, expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { buildProgram } from "../src/main.ts";
import { setupCommand, setupRuntime } from "../src/setup/command.ts";
import type { Prompts } from "../src/models/login.ts";

test("--version prints the package version", async () => {
  const out: string[] = [];
  const p = buildProgram().exitOverride().configureOutput({ writeOut: (s) => out.push(s) });
  await expect(p.parseAsync(["--version"], { from: "user" })).rejects.toThrow();
  expect(out.join("")).toContain("0.3.0");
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

test("mcp-exec subcommand is removed in v3", async () => {
  const helpOut: string[] = [];
  const p = buildProgram().exitOverride().configureOutput({ writeOut: (s) => helpOut.push(s) });
  await expect(p.parseAsync(["--help"], { from: "user" })).rejects.toThrow();
  expect(helpOut.join("")).not.toContain("mcp-exec");
  expect(buildProgram().commands.find((c) => c.name() === "mcp-exec")).toBeUndefined();
});

test("only src/tui/screen imports pi-tui, and only main.ts reaches the screen, with import()", () => {
  const screen = join("src", "tui", "screen") + sep;
  const imports = (f: string) => {
    const text = readFileSync(f, "utf8");
    // `from "x"` and `import "x"` are static, types included; `import("x")` is dynamic.
    const of = (re: RegExp) => [...text.matchAll(re)].map((m) => m[1]!);
    return { static: of(/\b(?:from|import)\s*["']([^"']+)["']/g), dynamic: of(/\bimport\(\s*["']([^"']+)["']\s*\)/g) };
  };
  const intoScreen = (f: string, spec: string) => spec.startsWith(".") && join(dirname(f), spec).startsWith(screen);
  const files = [...new Bun.Glob("src/**/*.ts").scanSync(".")];
  const outside = files.filter((f) => !f.startsWith(screen));
  const piTui = (spec: string) => spec === "@earendil-works/pi-tui" || spec.startsWith("@earendil-works/pi-tui/");

  expect(files.filter((f) => f.startsWith(screen) && imports(f).static.some(piTui)).length).toBeGreaterThan(0);
  expect(outside.filter((f) => [...imports(f).static, ...imports(f).dynamic].some(piTui))).toEqual([]);
  expect(outside.filter((f) => imports(f).static.some((spec) => intoScreen(f, spec)))).toEqual([]);
  expect(outside.filter((f) => imports(f).dynamic.some((spec) => intoScreen(f, spec)))).toEqual([join("src", "main.ts")]);
  expect(imports(join("src", "main.ts")).dynamic).toContain("./tui/screen/app.ts");
});

test("rho setup is registered with an optional section and --yes", () => {
  const setup = buildProgram().commands.find((c) => c.name() === "setup");
  expect(setup).toBeDefined();
  expect(setup!.options.map((o) => o.long)).toContain("--yes");
  expect(setup!.registeredArguments.map((a) => a.name())).toEqual(["section"]);
  expect(setup!.description()).toContain("set up rho");
});

test("only src/setup/clack.ts imports @clack/prompts", () => {
  const files = [...new Bun.Glob("src/**/*.{ts,tsx}").scanSync(".")];
  const importing = files.filter((f) => /@clack\/prompts/.test(readFileSync(f, "utf8")));
  expect(importing).toEqual([join("src", "setup", "clack.ts")]);
});

test("clackPrompts tells Esc apart from Ctrl+C across prompt kinds", async () => {
  const { PassThrough } = await import("node:stream");
  const { clackPrompts } = await import("../src/setup/clack.ts");
  const input = new PassThrough();
  const output = new PassThrough();
  const p = clackPrompts({ input, output });
  const send = (bytes: string) => setTimeout(() => input.write(bytes), 15);

  send("\x1b");
  expect(await p.select({ message: "s", options: [{ value: "a", label: "A" }] })).toBeUndefined();
  expect(p.cancelReason!()).toBe("skip");

  send("\x1b[B\r");
  expect(await p.select({ message: "s", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }] })).toBe("b");

  send("\x03");
  expect(await p.text({ message: "t" })).toBeUndefined();
  expect(p.cancelReason!()).toBe("quit");

  send("\x1b");
  expect(await p.autocomplete({ message: "a", options: [{ value: "x", label: "X" }] })).toBeUndefined();
  expect(p.cancelReason!()).toBe("skip");

  send("\x03");
  expect(await p.secret({ message: "sec" })).toBeUndefined();
  expect(p.cancelReason!()).toBe("quit");

  send("\x1b");
  expect(await p.confirm({ message: "c" })).toBeUndefined();
  expect(p.cancelReason!()).toBe("skip");

  send("\r");
  expect(await p.confirm({ message: "c2", initial: true })).toBe(true);
  expect(p.cancelReason!()).toBe("quit");
});

describe("rho setup command", () => {
  const tmp = () => mkdtempSync(join(tmpdir(), "rho-cli-setup-"));
  const noPrompts = (log: string[]): Prompts => ({
    async select(o) { log.push(o.message); return o.initial ?? o.options[0]?.value; },
    async autocomplete(o) { log.push(o.message); return o.initial ?? o.options[0]?.value; },
    async text(o) { log.push(o.message); return o.initial ?? ""; },
    async secret(o) { log.push(o.message); return ""; },
    info() {}, note() {},
    async confirm(o) { log.push(o.message); return o.initial ?? false; },
  });

  test("I10: without a terminal and without --yes it refuses at once instead of waiting for input", async () => {
    const errs: string[] = [];
    const log: string[] = [];
    const code = await setupCommand({ yes: false, env: {}, isTty: false, prompts: noPrompts(log), stderr: (l) => errs.push(l), makeRuntime: async () => { throw new Error("no runtime without a terminal"); } });
    expect(code).toBe(1);
    expect(errs).toEqual(["rho: setup needs a terminal; use --yes to take the defaults"]);
    expect(log).toEqual([]);
  });

  test("C1: the interactive command hands the wizard a runtime, so the first question is the provider", async () => {
    const dir = tmp();
    try {
      const log: string[] = [];
      let built = 0;
      const rt = {
        getProviders: () => [{ id: "acme", name: "Acme", auth: { apiKey: {} } }],
        getModels: () => [{ id: "m1", reasoning: false }],
        getProviderAuthStatus: () => ({ configured: true }),
      } as unknown as ModelRuntime;
      const env = { HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: join(dir, "config.toml"), DISCORD_BOT_TOKEN: "t" };
      await setupCommand({ yes: false, env, isTty: true, prompts: noPrompts(log), stderr: () => {}, execPath: join(dir, "rho"), makeRuntime: async () => (built++, rt) });
      expect(built).toBe(1);
      expect(log[0]).toBe("Which provider should rho use?");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("--yes needs no terminal and builds no runtime", async () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "config.toml"), '[platforms.discord]\nowner_id = "900000000000000009"\n[roles]\ndefault = "a/b"\n');
      const env = { HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: join(dir, "config.toml"), DISCORD_BOT_TOKEN: "t" };
      const code = await setupCommand({ yes: true, env, isTty: false, prompts: noPrompts([]), stderr: () => {}, execPath: join(dir, "rho"), makeRuntime: async () => { throw new Error("no"); } });
      expect(code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("setupRuntime builds pi's runtime over the config's data dir, or the default one, and lists pi's providers", async () => {
    const dir = tmp();
    try {
      mkdirSync(join(dir, "cfg"));
      writeFileSync(join(dir, "cfg", "config.toml"), `[general]\ndata_dir = "${join(dir, "mydata")}"\n`);
      const rt = await setupRuntime({ HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: join(dir, "cfg", "config.toml") }, join(dir, "rho"));
      expect(rt.getProviders().length).toBeGreaterThan(10);
      expect(existsSync(join(dir, "mydata", "agent", "models.json"))).toBe(true);
      await setupRuntime({ HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: join(dir, "none", "config.toml") }, join(dir, "rho"));
      expect(existsSync(join(dir, "xdg", "rho", "data", "agent", "models.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rho setup <section> runs one section without building a runtime when not provider; unknown prints valid names", async () => {
    const dir = tmp();
    try {
      writeFileSync(join(dir, "config.toml"), '[platforms.discord]\nowner_id = "900000000000000009"\n[roles]\ndefault = "a/b"\n');
      const env = { HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: join(dir, "config.toml"), DISCORD_BOT_TOKEN: "t" };
      const log: string[] = [];
      let built = 0;
      const makeRuntime = async () => { built++; return {} as ModelRuntime; };

      expect(await setupCommand({ yes: false, section: "platform", env, isTty: true, prompts: noPrompts(log), stderr: () => {}, execPath: join(dir, "rho"), makeRuntime })).toBe(0);
      expect(built).toBe(0);
      expect(log).toEqual([
        "Your Discord user ID (the only account rho answers)",
        "Channels rho answers without being mentioned (IDs, comma separated; empty for none)",
        'Home channel for rho notices ("dm", a channel ID, or empty for none)',
        "Environment variable holding the bot token",
      ]);

      const sLog: string[] = [];
      expect(await setupCommand({ yes: false, section: "search", env, isTty: true, prompts: noPrompts(sLog), stderr: () => {}, execPath: join(dir, "rho"), makeRuntime })).toBe(0);
      expect(built).toBe(0);
      expect(sLog).toEqual(["Web search provider"]);

      const p = noPrompts([]);
      const errs: string[] = [];
      expect(await setupCommand({ yes: false, section: "bogus", env, isTty: true, prompts: p, stderr: (l) => errs.push(l), execPath: join(dir, "rho"), makeRuntime })).toBe(1);
      expect(errs.join("\n")).toMatch(/provider.*platform.*search.*mcp/);

      expect(await setupCommand({ yes: true, section: "platform", env, isTty: false, prompts: noPrompts([]), stderr: () => {}, execPath: join(dir, "rho"), makeRuntime })).toBe(0);
      expect(await setupCommand({ yes: true, section: "search", env, isTty: false, prompts: noPrompts([]), stderr: () => {}, execPath: join(dir, "rho"), makeRuntime })).toBe(0);
      expect(built).toBe(0);

      // With no config and no default role, `--yes` on a single section refuses just like full `--yes`.
      const emptyDir = tmp();
      try {
        const emptyEnv = { HOME: emptyDir, XDG_DATA_HOME: join(emptyDir, "xdg"), RHO_CONFIG: join(emptyDir, "config.toml") };
        for (const section of ["platform", "search"] as const) {
          const yesErrs: string[] = [];
          expect(await setupCommand({ yes: true, section, env: emptyEnv, isTty: false, prompts: noPrompts([]), stderr: (l) => yesErrs.push(l), execPath: join(emptyDir, "rho"), makeRuntime })).toBe(1);
          expect(yesErrs.join(" ")).toContain("nothing to write yet");
        }
      } finally {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
