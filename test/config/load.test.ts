import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, findConfigFile, loadConfig, parseConfig } from "../../src/config/load.ts";

const base = `[general]\ntimezone = "UTC"\n[roles]\ndefault = "a/b"\n`;
const parse = (toml: string, env: Record<string, string> = {}) => parseConfig(toml, { HOME: "/u", ...env }, "/h/config.toml");

describe("config", () => {
  test("applies defaults", () => {
    const c = parse(base);
    expect(c.paths).toEqual({ configFile: "/h/config.toml", configDir: "/h", dataDir: "/u/.local/share/rho/data", workDir: "/u/.local/share/rho/workspace" });
    expect(c.timezone).toBe("UTC");
    expect(c.runs).toEqual({ maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true });
    expect(c.sessions).toEqual({ idleDisposeMinutes: 30, compactAtTokens: 120000 });
    expect(c.discord).toBeUndefined();
    expect(c.web).toEqual({
      enabled: true,
      listen: "127.0.0.1:7300",
      hostname: "127.0.0.1",
      port: 7300,
      trustedLan: [],
      trustedProxies: [],
      hosts: [],
    });
    expect(c.roles.default).toEqual({ model: "a/b", fallback: [] });
  });

  test("reads roles in string and table form", () => {
    const c = parse(`${base}[roles.research]\nmodel = "x/y:high"\nfallback = ["z/w", "@default"]\n`);
    expect(c.roles.research).toEqual({ model: "x/y:high", fallback: ["z/w", "@default"] });
  });

  test("reads [runs] progress and rejects unknown values", () => {
    expect(parse(`${base}[runs]\nprogress = "detailed"\n`).runs.progress).toBe("detailed");
    expect(() => parse(`${base}[runs]\nprogress = "verbose"\n`)).toThrow('runs.progress must be "default" or "detailed"');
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

  test("discord section needs owner_id digits; a missing token is left for serve to refuse", () => {
    const d = (id: string) => `${base}[discord]\nowner_id = "${id}"\nchannels = ["c1"]\n`;
    // Only `rho serve` needs the token (it starts Discord); `rho tui` and the wizard read the same file without it.
    expect(parse(d("123")).discord).toEqual({ tokenEnv: "DISCORD_BOT_TOKEN", ownerId: "123", channels: ["c1"] });
    expect(() => parse(d("abc"))).toThrow(/discord\.owner_id/);
    expect(() => parse(d("abc"), { DISCORD_BOT_TOKEN: "t" })).toThrow(/discord\.owner_id/);
    const c = parse(d("123"), { DISCORD_BOT_TOKEN: "t" });
    expect(c.discord).toEqual({ tokenEnv: "DISCORD_BOT_TOKEN", token: "t", ownerId: "123", channels: ["c1"] });
    expect(parse(`${base}[discord]\ntoken_env = "X"\nowner_id = "1"\n`, { X: "y" }).discord?.token).toBe("y");
    const home = (v: string) => parse(`${base}[discord]\nowner_id = "1"\nhome_channel = "${v}"\n`).discord?.homeChannel;
    expect(home("dm")).toBe("dm");
    expect(home("987654321")).toBe("987654321");
    expect(() => home("#general")).toThrow(/discord\.home_channel/);
  });

  test("rejects bad values, naming the key", () => {
    expect(() => parse(`[general]\ntimezone = "Mars/Base"\n[roles]\ndefault = "a/b"`)).toThrow(/timezone/);
    expect(() => parse(`${base}[runs]\nbusy_input = "x"\n`)).toThrow(/runs\.busy_input/);
    expect(parse(`${base}[runs]\nauto_resume = false\n`).runs.autoResume).toBe(false);

    expect(() => parse(`${base}[runs]\nauto_resume = "no"\n`)).toThrow(/runs\.auto_resume/);
    expect(() => parse(`${base}[runs]\nmax_turns = -1\n`)).toThrow(/runs\.max_turns/);
    expect(parse(`${base}[runs]\nmax_turns = 0\n`).runs.maxTurns).toBe(0);
    expect(() => parse(`${base}[runs]\nmax_minutes = "5"\n`)).toThrow(/runs\.max_minutes/);
    expect(() => parse(`${base}[roles]\n`)).toThrow(ConfigError);
    expect(() => parse("not = [valid")).toThrow(ConfigError);
  });

  test("[general] data_dir and work_dir; XDG_DATA_HOME default", () => {
    const g = parse(`[general]\ndata_dir = "/d"\nwork_dir = "/w"\n[roles]\ndefault = "a/b"\n`).paths;
    expect([g.dataDir, g.workDir]).toEqual(["/d", "/w"]);
    const x = parse(base, { XDG_DATA_HOME: "/xdg" }).paths;
    expect([x.dataDir, x.workDir]).toEqual(["/xdg/rho/data", "/xdg/rho/workspace"]);
  });

  test("~ expands to HOME and relative paths resolve against the config dir", () => {
    const p = parse(`[general]\ndata_dir = "~/x"\nwork_dir = "rel/dir"\n[roles]\ndefault = "a/b"\n`).paths;
    expect([p.dataDir, p.workDir]).toEqual(["/u/x", "/h/rel/dir"]);
  });

  test("a top-level timezone is an error pointing at [general]", () => {
    expect(() => parse(`timezone = "UTC"\n[roles]\ndefault = "a/b"\n`)).toThrow(/timezone must be under \[general\]/);
  });

  test("findConfigFile order", () => {
    const all = () => true;
    const env = { RHO_CONFIG: "/r/c.toml", XDG_CONFIG_HOME: "/xc", HOME: "/u" };
    expect(findConfigFile(env, "/bin/rho", all)).toBe("/r/c.toml");
    expect(findConfigFile({ HOME: "/u", XDG_CONFIG_HOME: "/xc" }, "/bin/rho", all)).toBe("/bin/config.toml");
    expect(findConfigFile({ HOME: "/u", XDG_CONFIG_HOME: "/xc" }, "/bin/rho", (p) => p === "/xc/rho/config.toml")).toBe("/xc/rho/config.toml");
    expect(findConfigFile({ HOME: "/u" }, "/bin/rho", (p) => p === "/u/.config/rho/config.toml")).toBe("/u/.config/rho/config.toml");
  });

  test("findConfigFile with nothing found lists the paths it tried", () => {
    const run = () => findConfigFile({ HOME: "/u" }, "/bin/rho", () => false);
    expect(run).toThrow(ConfigError);
    expect(run).toThrow(/\/bin\/config\.toml.*\/u\/\.config\/rho\/config\.toml/s);
  });

  test("a set but missing RHO_CONFIG is an error, not a fall-through", () => {
    const run = () => findConfigFile({ RHO_CONFIG: "/r/c.toml", HOME: "/u" }, "/bin/rho", (p) => p !== "/r/c.toml");
    expect(run).toThrow(ConfigError);
    expect(run).toThrow("RHO_CONFIG=/r/c.toml does not exist");
  });

  test("loadConfig reads config.toml and .env without overwriting process.env", () => {
    const home = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(home, "config.toml"), `${base}[discord]\ntoken_env = "RHO_T_TOK"\nowner_id = "1"\n`);
    writeFileSync(join(home, ".env"), `# c\nRHO_T_TOK="fromfile"\nRHO_T_KEEP='new'\nexport RHO_T_X=plain\n`);
    process.env.RHO_T_KEEP = "old";
    delete process.env.RHO_T_TOK;
    const c = loadConfig(join(home, "config.toml"));
    expect(c.discord?.token).toBe("fromfile");
    expect(process.env.RHO_T_KEEP).toBe("old");
    expect(process.env.RHO_T_X).toBe("plain");
    expect(c.paths.configDir).toBe(home);
  });

  test("loadConfig loads .env into the env it is given and parses with it", () => {
    const home = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(home, "config.toml"), `${base}[discord]\ntoken_env = "TOK"\nowner_id = "1"\n`);
    writeFileSync(join(home, ".env"), `TOK=fromfile\n`);
    const env: Record<string, string | undefined> = { HOME: "/u" };
    const c = loadConfig(join(home, "config.toml"), env);
    expect(c.discord?.token).toBe("fromfile");
    expect(env.TOK).toBe("fromfile");
    expect(c.paths.dataDir).toBe("/u/.local/share/rho/data");
  });

  test("loadConfig reports every variable name .env defines, including one the process already had", () => {
    const home = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(home, "config.toml"), base);
    writeFileSync(join(home, ".env"), `# c\nA=1\nexport B="2"\nA=3\nHAD=old\n`);
    const c = loadConfig(join(home, "config.toml"), { HOME: "/u", HAD: "x" });
    expect(c.dotenvNames).toEqual(["A", "B", "HAD"]);
    const none = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(none, "config.toml"), base);
    expect(loadConfig(join(none, "config.toml"), { HOME: "/u" }).dotenvNames).toEqual([]);
  });

  test(".env: a quoted value keeps its content and drops a trailing comment", () => {
    const home = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(home, "config.toml"), base);
    writeFileSync(join(home, ".env"), `A="x" # c\nB='y z'   # c\nC=plain # c\nD="has # inside"\nE="unterminated # c\nF="a\\"#b"\nG="x\\" #y"\nH="a\\\\\\"#b"\n`);
    const env: Record<string, string | undefined> = { HOME: "/u" };
    loadConfig(join(home, "config.toml"), env);
    expect([env.A, env.B, env.C, env.D, env.E, env.F, env.G, env.H]).toEqual([
      "x", "y z", "plain", "has # inside", '"unterminated', 'a"#b', 'x" #y', 'a\\"#b',
    ]);
  });

  test("loadConfig without the file is a ConfigError", () => {
    expect(() => loadConfig(join(mkdtempSync(join(tmpdir(), "rho-cfg-")), "config.toml"))).toThrow(/config\.toml/);
  });
  test("[approval] defaults, validation and round trip", () => {
    expect(parse(base).approval).toEqual({ mode: "ask", policy: "", timeoutSeconds: 300, allow: [], ask: [], deny: [] });
    expect(() => parse(`${base}[approval]\nmode = "yolo"\n`)).toThrow(/approval\.mode must be "ask" or "auto"/);
    expect(() => parse(`${base}[approval]\ntimeout_seconds = 0\n`)).toThrow(/approval\.timeout_seconds must be a positive integer/);
    expect(() => parse(`${base}[approval]\ntrusted_mcp = ["docs"]\n`)).toThrow(/approval\.trusted_mcp was removed in v3; delete the trusted_mcp line under \[approval\] in config\.toml/);
    expect(() => parse(`${base}[approval]\nallow = ["Foo(x)"]\n`)).toThrow(/^approval\.allow\[0\]: Foo\(x\)/);
    expect(() => parse(`${base}[approval]\nallow = ["Read", "Foo(x)"]\n`)).toThrow(
      "approval.allow[1]: Foo(x): only Bash, Read, Write, Edit, Ls, Grep and Find take an argument",
    );
    const c = parse(`${base}[approval]\nmode = "auto"\npolicy = "be careful"\ndeny = ["Bash(rm*)"]\n`);
    expect(c.approval).toMatchObject({ mode: "auto", policy: "be careful", deny: ["Bash(rm*)"] });
  });

  test("[search] defaults to off, resolves key env vars, and validates provider and searxng base_url", () => {
    expect(parse(base).search).toEqual({ provider: "off" });
    expect(parse(`${base}[search]\nprovider = "duckduckgo"\n`).search).toEqual({ provider: "duckduckgo" });
    expect(parse(`${base}[search]\nprovider = "brave"\n`, { HOME: "/u", BRAVE_API_KEY: "b-key" }).search).toEqual({
      provider: "brave",
      apiKeyEnv: "BRAVE_API_KEY",
      apiKey: "b-key",
    });
    expect(parse(`${base}[search]\nprovider = "tavily"\napi_key_env = "MY_TAVILY"\n`, { HOME: "/u", MY_TAVILY: "t-key" }).search).toEqual({
      provider: "tavily",
      apiKeyEnv: "MY_TAVILY",
      apiKey: "t-key",
    });
    expect(parse(`${base}[search]\nprovider = "exa"\n`, { HOME: "/u" }).search).toEqual({
      provider: "exa",
      apiKeyEnv: "EXA_API_KEY",
    });
    expect(parse(`${base}[search]\nprovider = "searxng"\nbase_url = "http://localhost:8080"\n`).search).toEqual({
      provider: "searxng",
      baseUrl: "http://localhost:8080",
    });
    expect(() => parse(`${base}[search]\nprovider = "google"\n`)).toThrow(/search\.provider/);
    expect(() => parse(`${base}[search]\nprovider = "brave"\napi_key_env = "BAD KEY"\n`)).toThrow(/search\.api_key_env/);
    expect(() => parse(`${base}[search]\nprovider = "searxng"\n`)).toThrow(/search\.base_url is required/);
    expect(() => parse(`${base}[search]\nprovider = "searxng"\nbase_url = "ftp://bad"\n`)).toThrow(/search\.base_url must be a valid http/);
  });

  test("reads [web] settings, credentials (both-or-none), and validates CIDRs/IPs", () => {
    const w = parse(`${base}[web]\nenabled = true\nlisten = "[::1]:8443"\ntrusted_lan = ["192.168.1.0/24", "fd00::/8"]\ntrusted_proxies = ["127.0.0.1"]\nhosts = ["rho.example.com"]\n`, {
      RHO_WEB_USER: "alice",
      RHO_WEB_PASSWORD: "secret",
    });
    expect(w.web).toEqual({
      enabled: true,
      listen: "[::1]:8443",
      hostname: "::1",
      port: 8443,
      trustedLan: ["192.168.1.0/24", "fd00::/8"],
      trustedProxies: ["127.0.0.1"],
      hosts: ["rho.example.com"],
      credentials: { user: "alice", password: "secret" },
    });
    // Having only one credential is the same as having none.
    expect(parse(base, { RHO_WEB_USER: "alice" }).web.credentials).toBeUndefined();
    expect(parse(base, { RHO_WEB_PASSWORD: "secret" }).web.credentials).toBeUndefined();
    // Invalid listen / CIDR / proxy IP.
    expect(() => parse(`${base}[web]\nlisten = "not-a-port"\n`)).toThrow(/web\.listen/);
    expect(() => parse(`${base}[web]\ntrusted_lan = ["192.168.1.1"]\n`)).toThrow(/web\.trusted_lan/);
    expect(() => parse(`${base}[web]\ntrusted_proxies = ["192.168.1.0/24"]\n`)).toThrow(/web\.trusted_proxies/);
  });

  test("reads [log] defaults and validates level, max_size_mb, keep", () => {
    expect(parse(base).log).toEqual({ level: "info", maxSizeMb: 10, keep: 5 });
    expect(parse(`${base}[log]\nlevel = "debug"\nmax_size_mb = 25\nkeep = 0\n`).log).toEqual({
      level: "debug",
      maxSizeMb: 25,
      keep: 0,
    });
    expect(() => parse(`${base}[log]\nlevel = "verbose"\n`)).toThrow(/log\.level/);
    expect(() => parse(`${base}[log]\nmax_size_mb = 0\n`)).toThrow(/log\.max_size_mb/);
    expect(() => parse(`${base}[log]\nkeep = -1\n`)).toThrow(/log\.keep/);
  });

  test("reads [experimental] approval_decision default and validates boolean", () => {
    expect(parse(base).experimental).toEqual({ approvalDecision: false });
    expect(parse(`${base}[experimental]\napproval_decision = true\n`).experimental).toEqual({
      approvalDecision: true,
    });
    expect(() => parse(`${base}[experimental]\napproval_decision = "yes"\n`)).toThrow(/experimental\.approval_decision/);
  });
});
