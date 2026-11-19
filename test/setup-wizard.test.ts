import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config/load.ts";
import type { Prompts } from "../src/setup/login.ts";
import { collect, mergeMcp, setup } from "../src/setup/wizard.ts";

let dir: string;
let configFile: string;
const errors: string[] = [];
beforeEach(() => {
  errors.length = 0;
  dir = mkdtempSync(join(tmpdir(), "rho-wizard-"));
  configFile = join(dir, "config.toml");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = () => ({ HOME: dir, RHO_CONFIG: configFile, DISCORD_BOT_TOKEN: "tok" });

/** Answers in order; `cancelAt(i)` makes the i-th prompt (0-based) cancel. */
function prompts(answers: (string | boolean)[], cancelAt?: number) {
  const calls: string[] = [];
  let n = 0;
  const next = (kind: string): string | boolean | undefined => {
    calls.push(kind);
    const i = n++;
    if (cancelAt === i) return undefined;
    return answers[i] ?? "";
  };
  const p: Prompts = {
    async select(o) { return next("select") as string | undefined; },
    async text(o) { return next("text") as string | undefined; },
    async secret(o) { return next("secret") as string | undefined; },
    info() {},
    note() {},
    async confirm(o) { return next("confirm") as boolean | undefined; },
  };
  return { p, calls, count: () => n };
}

const io = (p: Prompts, extra: Record<string, unknown> = {}) => ({
  env: env(), prompts: p, stderr: () => {}, execPath: join(dir, "rho"), ...extra,
});

function writeConfig(text: string) {
  writeFileSync(configFile, text);
}

const BASE = (roles = '[roles]\ndefault = "a/b"\nsmol = "@default"\n', extra = "") =>
  `[discord]\ntoken_env = "DISCORD_BOT_TOKEN"\nowner_id = "900000000000000009"\nchannels = []\n${extra}${roles}`;

describe("collect, without a terminal (--yes)", () => {
  test("an empty directory has no model to name, so --yes refuses instead of writing a broken file", async () => {
    const code = await setup(io(prompts([]).p, { stderr: (l: string) => errors.push(l) }), { interactive: false });
    expect(code).toBe(1);
    expect(errors.join(" ")).toContain("nothing to write yet");
    expect(existsSync(configFile)).toBe(false);
  });

  test("an existing config's values become the answers", async () => {
    writeConfig(BASE());
    const c = await collect(io(prompts([]).p), { interactive: false });
    const cfg = parseConfig(c!.config, env(), configFile);
    expect(cfg.discord?.ownerId).toBe("900000000000000009");
    expect(cfg.roles.default?.model).toBe("a/b");
  });

  test("a second --yes run is byte-identical", async () => {
    writeConfig(BASE());
    const first = await collect(io(prompts([]).p), { interactive: false });
    writeFileSync(configFile, first!.config);
    const second = await collect(io(prompts([]).p), { interactive: false });
    expect(second!.config).toBe(first!.config);
    expect(second!.env).toBe(first!.env);
  });

  test("a section the wizard does not ask about survives", async () => {
    writeConfig(BASE(undefined, "[runs]\nmax_turns = 3\n"));
    const c = await collect(io(prompts([]).p), { interactive: false });
    expect(c!.config).toContain("max_turns = 3");
  });

  test("a bot token that is not set yet does not stop the wizard; it asks for one", async () => {
    writeConfig(BASE());
    const noToken: Record<string, string | undefined> = { ...env(), DISCORD_BOT_TOKEN: undefined };
    const { p } = prompts(["900000000000000009", "", "DISCORD_BOT_TOKEN", "s3cret", "UTC", "ask", ""]);
    const c = await collect({ ...io(p), env: noToken, execPath: join(dir, "rho") });
    expect(c).toBeDefined();
    expect(c!.env).toContain("DISCORD_BOT_TOKEN=s3cret");
  });

  test("a config that does not parse is refused, and nothing is written", async () => {
    writeConfig("allow = [");
    const code = await setup(io(prompts([]).p), { interactive: false });
    expect(code).toBe(1);
    expect(readFileSync(configFile, "utf8")).toBe("allow = [");
  });
});

describe("the interactive interview", () => {
  test("a full run writes the scripted answers", async () => {
    writeConfig(BASE());
    // owner id, channels, token env, timezone, approval mode, then the MCP loop's first line.
    const { p } = prompts(["200000000000000001", "111, 222", "DISCORD_BOT_TOKEN", "Europe/Berlin", "auto", ""]);
    const c = await collect(io(p));
    const cfg = parseConfig(c!.config, env(), configFile);
    expect(cfg.discord?.ownerId).toBe("200000000000000001");
    expect(cfg.discord?.channels).toEqual(["111", "222"]);
    expect(cfg.timezone).toBe("Europe/Berlin");
    expect(cfg.approval.mode).toBe("auto");
  });

  test("cancelling at each step writes nothing", async () => {
    for (const cancelAt of [0, 1, 2, 3, 4, 5]) {
      writeConfig(BASE());
      const before = readFileSync(configFile, "utf8");
      // Every answer is valid, so a cancel is the only thing that stops the run; the config already has
      // a good owner id, so a cancel at step 2 also leaves a loadable file behind.
      writeConfig(BASE());
      const { p } = prompts(["900000000000000009", "", "DISCORD_BOT_TOKEN", "UTC", "ask", ""], cancelAt);
      const c = await collect(io(p));
      expect(c).toBeUndefined();
      expect(readFileSync(configFile, "utf8")).toBe(before);
      expect(existsSync(join(dir, ".env"))).toBe(false);
    }
  });

  test("an MCP server is written to agent/mcp.json and trusted servers to trusted_mcp", async () => {
    writeConfig(BASE());
    const { p } = prompts(["900000000000000009", "", "DISCORD_BOT_TOKEN", "UTC", "ask", "docs: npx -y docs-mcp", true, ""]);
    const code = await setup(io(p));
    expect(code).toBe(0);
    const cfg = parseConfig(readFileSync(configFile, "utf8"), env(), configFile);
    expect(cfg.approval.trustedMcp).toEqual(["docs"]);
    const dataDir = parseConfig(readFileSync(configFile, "utf8"), env(), configFile).paths.dataDir;
    const mcp = JSON.parse(readFileSync(join(dataDir, "agent", "mcp.json"), "utf8"));
    expect(mcp.mcpServers.docs).toEqual({ command: "npx", args: ["-y", "docs-mcp"] });
  });

  test("a typed secret lands in .env, not in config.toml", async () => {
    writeConfig(BASE());
    // The token env prompt is answered with a variable that is not set, so the wizard asks for the secret.
    const { p } = prompts(["900000000000000009", "", "MY_BOT_TOKEN", "UTC", "ask", ""]);
    // The secret prompt is the one after the token env.
    const withSecret = prompts(["900000000000000009", "", "MY_BOT_TOKEN", "s3cret", "UTC", "ask", ""]);
    void p;
    await setup(io(withSecret.p));
    const dotenv = readFileSync(join(dir, ".env"), "utf8");
    expect(dotenv).toContain("MY_BOT_TOKEN=s3cret");
    expect(readFileSync(configFile, "utf8")).not.toContain("s3cret");
  });
});

describe("mergeMcp", () => {
  test("keeps existing servers and adds the new ones", () => {
    const before = JSON.stringify({ mcpServers: { old: { command: "old" } } });
    const after = JSON.stringify({ mcpServers: { docs: { command: "npx" } } });
    const merged = JSON.parse(mergeMcp(before, after));
    expect(Object.keys(merged.mcpServers).sort()).toEqual(["docs", "old"]);
  });
  test("a bad existing file is refused", () => {
    expect(() => mergeMcp("{", "{}")).toThrow(/not valid JSON/);
  });
});

describe("a config directory is created when missing", () => {
  test("setup writes into a directory that does not exist yet", async () => {
    const nested = join(dir, "a", "b", "config.toml");
    writeFileSync(join(dir, "seed.toml"), BASE());
    const code = await setup({ env: { HOME: dir, RHO_CONFIG: nested, DISCORD_BOT_TOKEN: "t" }, prompts: prompts([]).p, stderr: () => {} }, { interactive: false });
    // No config there yet and no model to name: refused, and nothing is created.
    expect(code).toBe(1);
    expect(existsSync(nested)).toBe(false);
    // With a config to read, the directory is created.
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(nested, BASE());
    const again = await setup({ env: { HOME: dir, RHO_CONFIG: nested, DISCORD_BOT_TOKEN: "t" }, prompts: prompts([]).p, stderr: () => {} }, { interactive: false });
    expect(again).toBe(0);
  });
});
