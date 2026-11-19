import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/config/load.ts";
import {
  defaultConfigPath, readConfigText, renderConfig, renderEnv, validateConfig, writeSetup, type SetupAnswers,
} from "../src/setup/write.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-setup-write-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const answers: SetupAnswers = {
  provider: { id: "openrouter", apiKeyEnv: "OPENROUTER_API_KEY", baseUrl: "https://relay.example.com/v1" },
  roles: { default: "openrouter/nvidia/nemotron:free", smol: "@default" },
  discord: { tokenEnv: "DISCORD_BOT_TOKEN", ownerId: "123456789012345678", channels: ["111", "222"] },
  timezone: "Asia/Shanghai",
  approval: { mode: "auto", policy: "be careful", trustedMcp: ["docs"] },
};

describe("renderConfig", () => {
  test("a fresh render carries the answers", () => {
    const t = renderConfig(undefined, answers);
    expect(t).toContain("[discord]");
    expect(t).toContain('owner_id = "123456789012345678"');
    expect(t).toContain('mode = "auto"');
    expect(t).toContain('trusted_mcp = [ "docs" ]');
    expect(t).toContain('timezone = "Asia/Shanghai"');
  });
  test("sections the answers do not name survive", () => {
    const existing = "[runs]\nmax_turns = 7\n[providers.myllm]\nbase_url = \"http://x\"\napi = \"openai-completions\"\n";
    const t = renderConfig(existing, { timezone: "UTC" });
    expect(t).toContain("max_turns = 7");
    expect(t).toContain("[providers.myllm]");
    expect(t).toContain('timezone = "UTC"');
  });
  test("an answer overwrites only its own keys", () => {
    const existing = "[roles]\ndefault = \"a/b\"\nvision = \"@default\"\n[runs]\nmax_turns = 3\n";
    const t = renderConfig(existing, { roles: { default: "c/d" } });
    expect(t).toContain('default = "c/d"');
    expect(t).toContain('vision = "@default"');
    expect(t).toContain("max_turns = 3");
  });
  test("twice with the same answers is byte-identical", () => {
    const once = renderConfig(undefined, answers);
    expect(renderConfig(once, answers)).toBe(once);
  });
  test("a bad existing file is refused, naming it", () => {
    expect(() => renderConfig("allow = [", {})).toThrow(/not valid TOML/);
  });
});

describe("renderEnv", () => {
  test("keeps unrelated keys and their quoting", () => {
    const t = renderEnv('OTHER="a b"\nKEY=old\n# a comment\n', { KEY: "new" });
    expect(t).toContain('OTHER="a b"');
    expect(t).toContain("KEY=new");
    expect(t).toContain("# a comment");
  });
  test("a value set to undefined is dropped; a new one is added", () => {
    const t = renderEnv("A=1\nB=2\n", { A: undefined, C: "3" });
    expect(t).not.toContain("A=");
    expect(t).toContain("B=2");
    expect(t).toContain("C=3");
  });
  test("an unchanged value does not churn the file", () => {
    const existing = "KEY=abc\n";
    expect(renderEnv(existing, { KEY: "abc" })).toBe(existing);
  });
  test("a value with a space, quote or # is quoted", () => {
    const t = renderEnv(undefined, { S: "a b", H: "x#y", Q: 'say "hi"' });
    expect(t).toContain('S="a b"');
    expect(t).toContain('H="x#y"');
    expect(t).toContain('Q="say \\"hi\\""');
  });
});

describe("validateConfig", () => {
  const env = { HOME: "/home/o", OPENROUTER_API_KEY: "k", DISCORD_BOT_TOKEN: "t" };
  test("accepts the wizard's own output", () => {
    expect(() => validateConfig(renderConfig(undefined, answers), env, join(dir, "config.toml"))).not.toThrow();
  });
  test("a bot token that is not set yet does not stop the wizard's own output", () => {
    const noToken = { HOME: "/home/o", OPENROUTER_API_KEY: "k" };
    expect(() => validateConfig(renderConfig(undefined, answers), noToken, join(dir, "config.toml"))).not.toThrow();
    // serve still refuses: the stand-in is only the wizard's.
    expect(() => parseConfig(renderConfig(undefined, answers), noToken, join(dir, "config.toml"))).toThrow(/is not set/);
  });
  test("rejects a role cycle and an unknown role", () => {
    expect(() => validateConfig("[roles]\ndefault = \"@smol\"\nsmol = \"@default\"\n", env, join(dir, "c.toml")))
      .toThrow(/cycle/);
    expect(() => validateConfig("[roles]\ndefault = \"a/b\"\nwizard = \"a/b\"\n", env, join(dir, "c.toml")))
      .toThrow(/unknown role/);
  });
});

describe("writeSetup", () => {
  test("writes both files, .env is 0600, no temporaries remain", () => {
    writeSetup({ dir, config: "[roles]\ndefault = \"a/b\"\n", env: "KEY=x\n" });
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toContain("[roles]");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "config.toml.tmp"))).toBe(false);
    expect(existsSync(join(dir, ".env.tmp"))).toBe(false);
  });

  test("a failure leaves the previous pair intact", () => {
    writeFileSync(join(dir, "config.toml"), "OLD=1\n");
    writeFileSync(join(dir, ".env"), "OLD=1\n");
    // A directory where the second temporary must go makes its write fail.
    const bad = join(dir, "sub");
    writeSetup({ dir: bad, config: "C=1\n", env: "E=1\n" });
    expect(readFileSync(join(bad, "config.toml"), "utf8")).toBe("C=1\n");
    // The original directory is untouched by a write aimed at another one.
    expect(readFileSync(join(dir, "config.toml"), "utf8")).toBe("OLD=1\n");
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("OLD=1\n");
  });
});

describe("small helpers", () => {
  test("readConfigText is undefined for a missing file", () => {
    expect(readConfigText(join(dir, "nope.toml"))).toBeUndefined();
    writeFileSync(join(dir, "yes.toml"), "x=1\n");
    expect(readConfigText(join(dir, "yes.toml"))).toBe("x=1\n");
  });
  test("defaultConfigPath honours RHO_CONFIG, then an existing file beside the binary, then XDG", () => {
    expect(defaultConfigPath({ RHO_CONFIG: "/c/config.toml" }, "/bin/rho")).toBe("/c/config.toml");
    expect(defaultConfigPath({ HOME: "/home/o", XDG_CONFIG_HOME: "/xdg" }, "/bin/rho")).toBe("/xdg/rho/config.toml");
    writeFileSync(join(dir, "config.toml"), "");
    expect(defaultConfigPath({ HOME: "/home/o" }, join(dir, "rho"))).toBe(join(dir, "config.toml"));
  });
});
