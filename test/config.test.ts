import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, parseConfig, resolveHome } from "../src/config/load.ts";

const base = `timezone = "UTC"\n[roles]\ndefault = "a/b"\n`;
const parse = (toml: string, env: Record<string, string> = {}) => parseConfig(toml, env, "/h");

describe("config", () => {
  test("applies defaults", () => {
    const c = parse(base);
    expect(c.home).toBe("/h");
    expect(c.runs).toEqual({ maxTurns: 200, maxMinutes: 20, progressEvery: 10, cleanupProgress: false, busyInput: "steer" });
    expect(c.sessions).toEqual({ idleDisposeMinutes: 30, compactAtTokens: 120000 });
    expect(c.discord).toBeUndefined();
    expect(c.roles.default).toEqual({ model: "a/b", fallback: [] });
  });

  test("reads roles in string and table form", () => {
    const c = parse(`${base}[roles.research]\nmodel = "x/y:high"\nfallback = ["z/w", "@default"]\n`);
    expect(c.roles.research).toEqual({ model: "x/y:high", fallback: ["z/w", "@default"] });
  });

  test("reads models and providers", () => {
    const c = parse(
      `${base}[models."local/q:32b"]\ncontext_window = 32_768\nvision = false\n[providers.openrouter]\nbase_url = "https://r/api/v1"\n`,
    );
    expect(c.models["local/q:32b"]).toEqual({ contextWindow: 32768, vision: false });
    expect(c.providers.openrouter).toEqual({ baseUrl: "https://r/api/v1" });
  });

  test("reads provider api, api_key_env and headers", () => {
    const c = parse(`${base}[providers.p]\napi = "openai-completions"\napi_key_env = "K"\nheaders = { X = "1" }\n`);
    expect(c.providers.p).toEqual({ api: "openai-completions", apiKeyEnv: "K", headers: { X: "1" } });
  });

  test("discord section needs owner_id digits and the token env", () => {
    const d = (id: string) => `${base}[discord]\nowner_id = "${id}"\nchannels = ["c1"]\n`;
    expect(() => parse(d("123"))).toThrow(/DISCORD_BOT_TOKEN is not set \(discord\.token_env\)/);
    expect(() => parse(d("abc"), { DISCORD_BOT_TOKEN: "t" })).toThrow(/discord\.owner_id/);
    const c = parse(d("123"), { DISCORD_BOT_TOKEN: "t" });
    expect(c.discord).toEqual({ tokenEnv: "DISCORD_BOT_TOKEN", token: "t", ownerId: "123", channels: ["c1"] });
    expect(parse(`${base}[discord]\ntoken_env = "X"\nowner_id = "1"\n`, { X: "y" }).discord?.token).toBe("y");
  });

  test("rejects bad values, naming the key", () => {
    expect(() => parse(`timezone = "Mars/Base"\n[roles]\ndefault = "a/b"`)).toThrow(/timezone/);
    expect(() => parse(`${base}[runs]\nbusy_input = "x"\n`)).toThrow(/runs\.busy_input/);
    expect(() => parse(`${base}[runs]\nmax_turns = -1\n`)).toThrow(/runs\.max_turns/);
    expect(parse(`${base}[runs]\nmax_turns = 0\n`).runs.maxTurns).toBe(0);
    expect(() => parse(`${base}[runs]\nmax_minutes = "5"\n`)).toThrow(/runs\.max_minutes/);
    expect(() => parse(`${base}[roles]\n`)).toThrow(ConfigError);
    expect(() => parse("not = [valid")).toThrow(ConfigError);
  });

  test("resolveHome", () => {
    expect(resolveHome({ HOME: "/u" })).toBe("/u/.rho");
    expect(resolveHome({ RHO_HOME: "~/x", HOME: "/u" })).toBe("/u/x");
    expect(resolveHome({ RHO_HOME: "/a" })).toBe("/a");
  });

  test("loadConfig reads rho.toml and .env without overwriting process.env", () => {
    const home = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(home, "rho.toml"), `${base}[discord]\ntoken_env = "RHO_T_TOK"\nowner_id = "1"\n`);
    writeFileSync(join(home, ".env"), `# c\nRHO_T_TOK="fromfile"\nRHO_T_KEEP='new'\nexport RHO_T_X=plain\n`);
    process.env.RHO_T_KEEP = "old";
    delete process.env.RHO_T_TOK;
    const c = loadConfig(home);
    expect(c.discord?.token).toBe("fromfile");
    expect(process.env.RHO_T_KEEP).toBe("old");
    expect(process.env.RHO_T_X).toBe("plain");
    expect(c.home).toBe(home);
  });

  test("loadConfig without rho.toml is a ConfigError", () => {
    expect(() => loadConfig(mkdtempSync(join(tmpdir(), "rho-cfg-")))).toThrow(/rho\.toml/);
  });
});
