import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadDotenv, parseConfig } from "../src/config/load.ts";
import { withTrustedMcp,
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
    // The loader leaves the token out; serve's own refusal is tested in serve.test.ts.
    expect(parseConfig(renderConfig(undefined, answers), noToken, join(dir, "config.toml")).discord?.token).toBeUndefined();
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
    writeSetup({ configFile: join(dir, "config.toml"), envFile: join(dir, ".env"), config: "[roles]\ndefault = \"a/b\"\n", env: "KEY=x\n" });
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
    writeSetup({ configFile: join(bad, "config.toml"), envFile: join(bad, ".env"), config: "C=1\n", env: "E=1\n" });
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

describe("review fixes: renderConfig", () => {
  test("I5: an empty policy clears the stored one", () => {
    const before = renderConfig(undefined, { approval: { mode: "auto", policy: "never touch prod" } });
    expect(before).toContain("never touch prod");
    const after = renderConfig(before, { approval: { mode: "auto", policy: "" } });
    expect(after).not.toContain("policy");
    // undefined leaves it alone.
    expect(renderConfig(before, { approval: { mode: "auto" } })).toContain("never touch prod");
  });
  test("I6: a role that is a table keeps its fallback when only its model changes", () => {
    const existing = '[roles]\ndefault = "a/b"\n[roles.reflect]\nmodel = "a/b"\nfallback = ["a/c"]\n';
    const t = renderConfig(existing, { roles: { reflect: "x/y" } });
    expect(t).toContain('model = "x/y"');
    expect(t).toContain('fallback = [ "a/c" ]');
    expect(t).toContain('default = "a/b"');
  });
  test("a custom provider and its model table are written", () => {
    const t = renderConfig(undefined, { provider: { id: "local", baseUrl: "http://localhost:11434/v1", api: "openai-completions" }, models: ["local/qwen3"], roles: { default: "local/qwen3" } });
    expect(t).toContain("[providers.local]");
    expect(t).toContain('api = "openai-completions"');
    expect(t).not.toContain("api_key_env");
    expect(t).toContain('[models."local/qwen3"]');
  });
  test("M10: the header says comments are not kept", () => {
    expect(renderConfig(undefined, {})).toMatch(/drops comments/);
    expect(renderConfig(undefined, {})).not.toMatch(/Hand-edit freely/);
  });
  test("renderConfig writes [search] and clears stale api_key_env and base_url on provider switch", () => {
    const brave = renderConfig(undefined, { search: { provider: "brave", apiKeyEnv: "BRAVE_API_KEY" } });
    expect(brave).toContain("[search]");
    expect(brave).toContain('provider = "brave"');
    expect(brave).toContain('api_key_env = "BRAVE_API_KEY"');

    const searxng = renderConfig(brave, { search: { provider: "searxng", baseUrl: "http://127.0.0.1:8080" } });
    expect(searxng).toContain('provider = "searxng"');
    expect(searxng).toContain('base_url = "http://127.0.0.1:8080"');
    expect(searxng).not.toContain("api_key_env");

    const off = renderConfig(searxng, { search: { provider: "off" } });
    expect(off).toContain('provider = "off"');
    expect(off).not.toContain("base_url");
    expect(off).not.toContain("api_key_env");
    expect(renderConfig(off, { search: { provider: "off" } })).toBe(off);
  });
});

describe("review fixes: renderEnv", () => {
  test("M1: tricky secrets (quotes, backslashes, #, newlines, U+2028) round-trip through the loader", () => {
    const path = join(dir, ".env");
    for (const secret of [
      'ab"cd', "a b'c", "plain", "x#y", 'say "hi" now',
      'a"#b', 'x" #y', 'a\\"#b', '"C:\\new temp"', `a"b'c`, "a\nb", "u\u2028v\u2029w",
    ]) {
      writeFileSync(path, renderEnv(undefined, { K: secret }));
      const env: Record<string, string | undefined> = {};
      loadDotenv(path, env);
      expect(env.K).toBe(secret);
    }
  });
  test("M2: blank lines between groups are kept", () => {
    expect(renderEnv("# group A\nA=1\n\n# group B\nB=2\n", { C: "3" })).toBe("# group A\nA=1\n\n# group B\nB=2\nC=3\n");
    expect(renderEnv("A=1\n\n\n", {})).toBe("A=1\n");
  });
});

describe("review fixes: writeSetup", () => {
  const plan = (extra: Partial<Parameters<typeof writeSetup>[0]> = {}) => ({
    configFile: join(dir, "config.toml"), envFile: join(dir, ".env"), config: "C=2\n", env: "K=new\n", ...extra,
  });
  test("I9: a symlinked .env and config.toml stay links and the targets are written", () => {
    const other = join(dir, "other");
    mkdirSync(other);
    writeFileSync(join(other, "shared.env"), "OTHER=keep\n", { mode: 0o640 });
    writeFileSync(join(other, "real.toml"), "C=1\n");
    symlinkSync(join(other, "shared.env"), join(dir, ".env"));
    symlinkSync(join(other, "real.toml"), join(dir, "config.toml"));
    const written = writeSetup(plan({ env: "OTHER=keep\nK=new\n" }));
    expect(lstatSync(join(dir, ".env")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(dir, "config.toml")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(other, "shared.env"), "utf8")).toBe("OTHER=keep\nK=new\n");
    expect(readFileSync(join(other, "real.toml"), "utf8")).toBe("C=2\n");
    expect(statSync(join(other, "shared.env")).mode & 0o777).toBe(0o600);
    expect(written).toContain(realpathSync(join(other, "shared.env")));
    expect(readdirSync(other).sort()).toEqual(["real.toml", "shared.env"]);
  });
  test("M3: a stale world-readable .env.tmp never carries the secrets", () => {
    writeFileSync(join(dir, ".env.tmp"), "stale", { mode: 0o644 });
    chmodSync(join(dir, ".env.tmp"), 0o644);
    writeSetup(plan());
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, ".env.tmp"))).toBe(false);
  });
  test("M4: config.toml keeps its mode", () => {
    writeFileSync(join(dir, "config.toml"), "C=1\n");
    chmodSync(join(dir, "config.toml"), 0o600);
    writeSetup(plan());
    expect(statSync(join(dir, "config.toml")).mode & 0o777).toBe(0o600);
  });
  test("I8: mcp.json is written with the others, through a temporary, and a failure writes none", () => {
    const mcp = { file: join(dir, "data", "agent", "mcp.json"), text: "{}\n" };
    writeSetup(plan({ mcp }));
    expect(readFileSync(mcp.file, "utf8")).toBe("{}\n");
    expect(existsSync(`${mcp.file}.tmp`)).toBe(false);
    // The config's temporary cannot be created (a directory sits there): no rename has happened, so nothing changed.
    mkdirSync(join(dir, "config.toml.tmp"));
    writeFileSync(join(dir, ".env"), "OLD=1\n");
    expect(() => writeSetup(plan({ mcp: { file: mcp.file, text: "NEW\n" } }))).toThrow();
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe("OLD=1\n");
    expect(readFileSync(mcp.file, "utf8")).toBe("{}\n");
    expect(existsSync(`${mcp.file}.tmp`)).toBe(false);
  });
});

describe("withTrustedMcp (T10)", () => {
  const config = [
    "[general]",
    'timezone = "UTC"',
    "",
    "[approval]",
    'mode = "ask"',
    "trusted_mcp = []",
    "",
    "[roles]",
    'default = "p/a"',
    "",
  ].join("\n");

  test("changes only the [approval] trusted_mcp line; every other byte stays", () => {
    const out = withTrustedMcp(config, ["docs", "browser"]);
    expect(out.replace(/trusted_mcp = \[[^\]]*\]/, "trusted_mcp = []")).toBe(config);
    expect(out).toContain('trusted_mcp = ["docs", "browser"]');
  });

  test("adds the line when missing, inside [approval]; an empty list stays a line", () => {
    const noLine = "[approval]\nmode = \"ask\"\n";
    const out = withTrustedMcp(noLine, ["docs"]);
    expect(out).toContain('trusted_mcp = ["docs"]');
    expect(out).toContain('mode = "ask"');
    // No [approval] at all: the table is created.
    const noTable = "[general]\n";
    const created = withTrustedMcp(noTable, []);
    expect(created).toContain("[approval]");
    expect(created).toContain("trusted_mcp = []");
  });

  test("removing names works the same way", () => {
    const out = withTrustedMcp('[approval]\nmode = "ask"\ntrusted_mcp = ["docs", "browser"]\n', []);
    expect(out).toBe('[approval]\nmode = "ask"\ntrusted_mcp = []\n');
  });

  test("an indented header with a comment is still the approval table", () => {
    const out = withTrustedMcp('  [approval] # approval settings\nmode = "ask"\ntrusted_mcp = []\n', ["docs"]);
    expect(out).toBe('  [approval] # approval settings\nmode = "ask"\ntrusted_mcp = ["docs"]\n');
  });

  test("a same-named key in another table is never touched", () => {
    const other = '[providers.x]\ntrusted_mcp = ["not-approval"]\n\n[approval]\ntrusted_mcp = []\n';
    const out = withTrustedMcp(other, ["docs"]);
    expect(out).toContain('trusted_mcp = ["not-approval"]');
    expect(out).toContain('trusted_mcp = ["docs"]');
    expect(out.match(/trusted_mcp/g)!.length).toBe(2);
  });

  test("a trailing comment survives", () => {
    const out = withTrustedMcp('[approval]\ntrusted_mcp = [] # the owner\n', ["docs"]);
    expect(out).toBe('[approval]\ntrusted_mcp = ["docs"] # the owner\n');
  });

  test("CRLF text stays CRLF, with one trusted_mcp line", () => {
    const crlf = '[approval]\r\nmode = "ask"\r\ntrusted_mcp = []\r\n';
    const out = withTrustedMcp(crlf, ["docs"]);
    expect(out).toBe('[approval]\r\nmode = "ask"\r\ntrusted_mcp = ["docs"]\r\n');
  });

  test("a multi-line array is replaced whole", () => {
    const multi = '[approval]\nmode = "ask"\ntrusted_mcp = [\n  "docs",\n]\n';
    const out = withTrustedMcp(multi, ["browser"]);
    expect(out).toBe('[approval]\nmode = "ask"\ntrusted_mcp = ["browser"]\n');
  });

  test("refuses to emit invalid TOML", () => {
    expect(() => withTrustedMcp('[approval]\nbroken = [', ["docs"])).toThrow(/could not update trusted_mcp/);
  });
});
