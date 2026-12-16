import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, findConfigFile, loadConfig, parseConfig } from "../../src/config/load.ts";
import { hasEnabledPlatform, platformSecretEnvNames } from "../../src/config/platforms.ts";

const base = `[general]\ntimezone = "UTC"\n[roles]\ndefault = "a/b"\n`;
const parse = (toml: string, env: Record<string, string> = {}) => parseConfig(toml, { HOME: "/u", ...env }, "/h/config.toml");

describe("config", () => {
  test("applies defaults", () => {
    const c = parse(base);
    expect(c.paths).toEqual({ configFile: "/h/config.toml", configDir: "/h", dataDir: "/u/.local/share/rho/data", workDir: "/u/.local/share/rho/workspace" });
    expect(c.timezone).toBe("UTC");
    expect(c.runs).toEqual({ maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true });
    expect(c.goal).toEqual({ maxRounds: 20, maxHours: 4 });
    expect(c.sessions).toEqual({ idleDisposeMinutes: 30, compactAt: 0.7 });
    expect(c.memory).toEqual({
      enabled: true,
      memoryBytes: 8192,
      userBytes: 4096,
      nudgeEveryTurns: 20,
      nudgeEveryMinutes: 0,
      idleRefreshMinutes: 5,
      noteBytes: 2048,
      injectMaxNotes: 5,
      injectMaxBytes: 4000,
      genericShare: 0.1,
    });
    expect(c.platforms).toEqual({});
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

  test("reads [acp.agents] with args, env references and cwd", () => {
    const c = parse(
      `${base}[acp.agents.claude]\ncommand = "claude-code-acp"\nargs = ["--acp"]\ncwd = "~/proj"\n[acp.agents.claude.env]\nANTHROPIC_API_KEY = "\${ANTHROPIC_API_KEY}"\nMODE = "test-\${SUFFIX}"\n`,
      { ANTHROPIC_API_KEY: "k-1", SUFFIX: "x" },
    );
    expect(c.acp.agents.claude).toEqual({
      command: "claude-code-acp",
      args: ["--acp"],
      env: { ANTHROPIC_API_KEY: "k-1", MODE: "test-x" },
      cwd: "/u/proj",
    });
    expect(parse(base).acp).toEqual({ agents: {} });
    expect(() => parse(`${base}[acp.agents.a]\nargs = []\n`)).toThrow(/acp\.agents\.a\.command is required/);
    expect(() => parse(`${base}[acp.agents.a]\ncommand = "x"\n[acp.agents.a.env]\nK = "\${MISSING}"\n`)).toThrow(/MISSING/);
    expect(() => parse(`${base}[acp.agents.a]\ncommand = "x"\nenv = { "bad name" = "v" }\n`)).toThrow(/valid environment variable name/);
  });

  test("reads [a2a.agents] client agents", () => {
    const c = parse(
      `${base}[a2a.agents.research]\nurl = "https://agent.example.com"\ntoken = "\${A2A_TOKEN}"\n`,
      { A2A_TOKEN: "t-1" },
    );
    expect(c.a2a.agents.research).toEqual({ url: "https://agent.example.com", token: "t-1" });
    expect(parse(base).a2a).toEqual({ agents: {} });
    expect(() => parse(`${base}[a2a.agents.a]\nurl = "ftp://x"\n`)).toThrow(/a2a\.agents\.a\.url/);
    expect(() => parse(`${base}[a2a.agents.a]\nurl = "https://x"\ntoken = "\${MISSING}"\n`)).toThrow(/MISSING/);
  });

  test("reads [platforms.a2a] and rejects the old [a2a.server] table", () => {
    const c = parse(
      `${base}[platforms.a2a]\ntoken_env = "MY_A2A"\nname = "rho-test"\ndescription = "test rho"\nidle_offload_days = 7\n`,
      { MY_A2A: "t" },
    );
    expect(c.platforms.a2a).toEqual({
      enabled: true,
      tokenEnv: "MY_A2A",
      token: "t",
      name: "rho-test",
      description: "test rho",
      idleOffloadDays: 7,
    });
    expect(parse(`${base}[platforms.a2a]\nenabled = false\n`).platforms.a2a?.enabled).toBe(false);
    expect(parse(`${base}[platforms.a2a]\n`).platforms.a2a?.token).toBeUndefined();
    expect(() => parse(`${base}[a2a.server]\n`)).toThrow(/moved to \[platforms\.a2a\]/);
  });

  test("reads QQ openids and resolves AppSecret only from its configured environment variable", () => {
    const defaults = parse(`${base}[platforms.qq]\napp_id = "app-1"\nowner_id = "owner-1"\n`);
    expect(defaults.platforms.qq).toEqual({
      enabled: true,
      appId: "app-1",
      appSecretEnv: "QQ_APP_SECRET",
      ownerId: "owner-1",
      groupOwnerIds: [],
      groups: [],
    });
    expect(hasEnabledPlatform(defaults.platforms)).toBe(true);
    expect(platformSecretEnvNames(defaults.platforms)).toEqual(["QQ_APP_SECRET"]);

    const qq = parse(
      `${base}[platforms.qq]\napp_id = "app/openid+with_punctuation="\napp_secret_env = "CUSTOM_QQ_SECRET"\nowner_id = "owner/openid+with_punctuation="\ngroup_owner_ids = ["member-one", "member/two"]\ngroups = ["group-one", "group/two"]\nhome_channel = "group/two"\n`,
      { CUSTOM_QQ_SECRET: "qq-env-secret" },
    );
    expect(qq.platforms.qq).toEqual({
      enabled: true,
      appId: "app/openid+with_punctuation=",
      appSecretEnv: "CUSTOM_QQ_SECRET",
      appSecret: "qq-env-secret",
      ownerId: "owner/openid+with_punctuation=",
      groupOwnerIds: ["member-one", "member/two"],
      groups: ["group-one", "group/two"],
      homeChannel: "group/two",
    });
    expect(platformSecretEnvNames(qq.platforms)).toEqual(["CUSTOM_QQ_SECRET"]);

    expect(() => parse(`${base}[platforms.qq]\nowner_id = "owner"\n`)).toThrow(/platforms\.qq\.app_id/);
    expect(() => parse(`${base}[platforms.qq]\napp_id = ""\nowner_id = "owner"\n`)).toThrow(/platforms\.qq\.app_id/);
    // The owner's openid is only learned by messaging the bot, so QQ may run without one.
    expect(parse(`${base}[platforms.qq]\napp_id = "app"\n`).platforms.qq).not.toHaveProperty("ownerId");
    expect(parse(`${base}[platforms.qq]\napp_id = "app"\nowner_id = ""\n`).platforms.qq).not.toHaveProperty("ownerId");
    expect(() => parse(`${base}[platforms.qq]\napp_id = "app"\nowner_id = "owner"\nhome_channel = ""\n`)).toThrow(/platforms\.qq\.home_channel/);
    expect(() => parse(`${base}[platforms.qq]\napp_id = "app"\nowner_id = "owner"\ngroups = "not-a-list"\n`)).toThrow(/platforms\.qq\.groups/);
    expect(() => parse(`${base}[platforms.qq]\napp_id = "app"\nowner_id = "owner"\napp_secret = "literal-secret"\n`)).toThrow(/app_secret_env/);

    const disabled = parse(`${base}[platforms.qq]\nenabled = false\napp_id = "app"\nowner_id = "owner"\n`);
    expect(hasEnabledPlatform(disabled.platforms)).toBe(false);
    expect(platformSecretEnvNames(disabled.platforms)).toEqual(["QQ_APP_SECRET"]);
  });

  test("reads roles in string and table form", () => {
    const c = parse(`${base}[roles.research]\nmodel = "x/y:high"\nfallback = ["z/w", "@default"]\n`);
    expect(c.roles.research).toEqual({ model: "x/y:high", fallback: ["z/w", "@default"] });
  });

  test("reads [sessions] compact_at as a window fraction and ignores the old compact_at_tokens", () => {
    expect(parse(`${base}[sessions]\ncompact_at = 0.5\n`).sessions.compactAt).toBe(0.5);
    expect(parse(`${base}[sessions]\ncompact_at = 0\n`).sessions.compactAt).toBe(0);
    expect(parse(`${base}[sessions]\ncompact_at_tokens = 120000\n`).sessions.compactAt).toBe(0.7);
    for (const bad of ["1", "1.5", "-0.1", '"0.7"']) {
      expect(() => parse(`${base}[sessions]\ncompact_at = ${bad}\n`)).toThrow(/sessions\.compact_at must be/);
    }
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

  test("[platforms.discord] parses, validates owner_id/home_channel, handles enabled=false, rejects legacy [discord] and unknown platforms", () => {
    const d = (id: string) => `${base}[platforms.discord]\nowner_id = "${id}"\nchannels = ["c1"]\n`;
    expect(parse(d("123")).platforms.discord).toEqual({ enabled: true, tokenEnv: "DISCORD_BOT_TOKEN", ownerId: "123", channels: ["c1"] });
    expect(() => parse(d("abc"))).toThrow(/platforms\.discord\.owner_id/);
    expect(() => parse(d("abc"), { DISCORD_BOT_TOKEN: "t" })).toThrow(/platforms\.discord\.owner_id/);
    const c = parse(d("123"), { DISCORD_BOT_TOKEN: "t" });
    expect(c.platforms.discord).toEqual({ enabled: true, tokenEnv: "DISCORD_BOT_TOKEN", token: "t", ownerId: "123", channels: ["c1"] });
    expect(parse(`${base}[platforms.discord]\ntoken_env = "X"\nowner_id = "1"\n`, { X: "y" }).platforms.discord?.token).toBe("y");
    const home = (v: string) => parse(`${base}[platforms.discord]\nowner_id = "1"\nhome_channel = "${v}"\n`).platforms.discord?.homeChannel;
    expect(home("dm")).toBe("dm");
    expect(home("987654321")).toBe("987654321");
    expect(() => home("#general")).toThrow(/platforms\.discord\.home_channel/);

    // Legacy top-level [discord] is refused with a migration hint.
    expect(() => parse(`${base}[discord]\nowner_id = "1"\n`)).toThrow(/\[discord\] has moved to \[platforms\.discord\]/);

    // Unknown platform errors naming known platforms.
    expect(() => parse(`${base}[platforms.irc]\nowner_id = "1"\n`)).toThrow(/unknown platform "platforms\.irc".*discord/);

    // [platforms.telegram] parses and validates owner_id, chats (including negative group IDs), and home_channel.
    const tg = parse(`${base}[platforms.telegram]\nowner_id = "12345"\nchats = ["-100999"]\nhome_channel = "dm"\n`, { TELEGRAM_BOT_TOKEN: "tg-tok" });
    expect(tg.platforms.telegram).toEqual({
      enabled: true,
      tokenEnv: "TELEGRAM_BOT_TOKEN",
      token: "tg-tok",
      ownerId: "12345",
      chats: ["-100999"],
      homeChannel: "dm",
    });
    expect(() => parse(`${base}[platforms.telegram]\nowner_id = "alice"\n`)).toThrow(/platforms\.telegram\.owner_id must be a Telegram user ID/);
    expect(() => parse(`${base}[platforms.telegram]\nowner_id = "123"\nchats = ["bad"]\n`)).toThrow(/platforms\.telegram\.chats\[0\]/);
    expect(() => parse(`${base}[platforms.telegram]\nowner_id = "123"\nhome_channel = "general"\n`)).toThrow(/platforms\.telegram\.home_channel/);

    // [platforms.slack] parses and validates owner_id, bot/app token env vars, and home_channel.
    const sl = parse(
      `${base}[platforms.slack]\nowner_id = "U012345"\nchannels = ["C111"]\nhome_channel = "dm"\n`,
      { SLACK_BOT_TOKEN: "xoxb-1", SLACK_APP_TOKEN: "xapp-1" },
    );
    expect(sl.platforms.slack).toEqual({
      enabled: true,
      botTokenEnv: "SLACK_BOT_TOKEN",
      botToken: "xoxb-1",
      appTokenEnv: "SLACK_APP_TOKEN",
      appToken: "xapp-1",
      ownerId: "U012345",
      channels: ["C111"],
      homeChannel: "dm",
    });
    expect(platformSecretEnvNames(sl.platforms)).toEqual(["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN"]);
    expect(() => parse(`${base}[platforms.slack]\nowner_id = "123"\n`)).toThrow(/platforms\.slack\.owner_id/);
    expect(() => parse(`${base}[platforms.slack]\nowner_id = "U1"\nhome_channel = "bad"\n`)).toThrow(/platforms\.slack\.home_channel/);

    // [platforms.matrix] parses and validates homeserver, owner_id MXID, rooms, and home_channel.
    const mx = parse(
      `${base}[platforms.matrix]\nhomeserver = "https://matrix.example.org/"\nowner_id = "@you:example.org"\nrooms = ["!r1:example.org", "#ops:example.org"]\nhome_channel = "dm"\n`,
      { MATRIX_ACCESS_TOKEN: "mx-tok" },
    );
    expect(mx.platforms.matrix).toEqual({
      enabled: true,
      homeserver: "https://matrix.example.org",
      accessTokenEnv: "MATRIX_ACCESS_TOKEN",
      accessToken: "mx-tok",
      ownerId: "@you:example.org",
      rooms: ["!r1:example.org", "#ops:example.org"],
      homeChannel: "dm",
    });
    expect(platformSecretEnvNames(mx.platforms)).toEqual(["MATRIX_ACCESS_TOKEN"]);
    expect(() => parse(`${base}[platforms.matrix]\nhomeserver = "ftp://bad"\nowner_id = "@u:ex"\n`)).toThrow(/platforms\.matrix\.homeserver/);
    expect(() => parse(`${base}[platforms.matrix]\nhomeserver = "https://m.ex"\nowner_id = "notmxid"\n`)).toThrow(/platforms\.matrix\.owner_id/);
    expect(() => parse(`${base}[platforms.matrix]\nhomeserver = "https://m.ex"\nowner_id = "@u:ex"\nrooms = ["bad"]\n`)).toThrow(/platforms\.matrix\.rooms\[0\]/);

    // enabled = false needs no token, and platformSecretEnvNames still lists disabled platforms' tokens.
    const disabled = parse(`${base}[platforms.discord]\nenabled = false\ntoken_env = "MY_DISC"\nowner_id = "1"\n`);
    expect(disabled.platforms.discord?.enabled).toBe(false);
    expect(disabled.platforms.discord?.token).toBeUndefined();
    expect(platformSecretEnvNames(disabled.platforms)).toEqual(["MY_DISC"]);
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
    writeFileSync(join(home, "config.toml"), `${base}[platforms.discord]\ntoken_env = "RHO_T_TOK"\nowner_id = "1"\n`);
    writeFileSync(join(home, ".env"), `# c\nRHO_T_TOK="fromfile"\nRHO_T_KEEP='new'\nexport RHO_T_X=plain\n`);
    process.env.RHO_T_KEEP = "old";
    delete process.env.RHO_T_TOK;
    const c = loadConfig(join(home, "config.toml"));
    expect(c.platforms.discord?.token).toBe("fromfile");
    expect(process.env.RHO_T_KEEP).toBe("old");
    expect(process.env.RHO_T_X).toBe("plain");
    expect(c.paths.configDir).toBe(home);
  });

  test("loadConfig loads .env into the env it is given and parses with it", () => {
    const home = mkdtempSync(join(tmpdir(), "rho-cfg-"));
    writeFileSync(join(home, "config.toml"), `${base}[platforms.discord]\ntoken_env = "TOK"\nowner_id = "1"\n`);
    writeFileSync(join(home, ".env"), `TOK=fromfile\n`);
    const env: Record<string, string | undefined> = { HOME: "/u" };
    const c = loadConfig(join(home, "config.toml"), env);
    expect(c.platforms.discord?.token).toBe("fromfile");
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
    expect(parse(base).approval).toEqual({ mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] });
    expect(parse(`${base}[approval]\ncron_timeout_seconds = 3600\n`).approval.cronTimeoutSeconds).toBe(3600);
    expect(() => parse(`${base}[approval]\nmode = "yolo"\n`)).toThrow(/approval\.mode must be "ask" or "auto"/);
    expect(() => parse(`${base}[approval]\ntimeout_seconds = 0\n`)).toThrow(/approval\.timeout_seconds must be a positive integer/);
    expect(() => parse(`${base}[approval]\ncron_timeout_seconds = 0\n`)).toThrow(/approval\.cron_timeout_seconds must be a positive integer/);
    expect(() => parse(`${base}[approval]\ncron_timeout_seconds = 1.5\n`)).toThrow(/approval\.cron_timeout_seconds must be a positive integer/);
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

  test("reads [goal] defaults, overrides, and rejects negative/invalid values", () => {
    expect(parse(base).goal).toEqual({ maxRounds: 20, maxHours: 4 });
    expect(parse(`${base}[goal]\nmax_rounds = 0\nmax_hours = 1.5\n`).goal).toEqual({ maxRounds: 0, maxHours: 1.5 });
    expect(() => parse(`${base}[goal]\nmax_rounds = -1\n`)).toThrow(/goal\.max_rounds/);
    expect(() => parse(`${base}[goal]\nmax_rounds = 1.5\n`)).toThrow(/goal\.max_rounds/);
    expect(() => parse(`${base}[goal]\nmax_hours = -0.5\n`)).toThrow(/goal\.max_hours/);
    expect(() => parse(`${base}[goal]\nmax_hours = "4"\n`)).toThrow(/goal\.max_hours/);
  });

  test("reads [memory] note settings and validates generic_share", () => {
    const c = parse(`${base}[memory]\nnote_bytes = 4096\ninject_max_notes = 3\ninject_max_bytes = 2000\ngeneric_share = 0.25\n`);
    expect(c.memory).toMatchObject({ noteBytes: 4096, injectMaxNotes: 3, injectMaxBytes: 2000, genericShare: 0.25 });
    expect(parse(`${base}[memory]\ngeneric_share = 1\n`).memory.genericShare).toBe(1);
    for (const bad of ["0", "-0.1", "1.5", '"0.1"']) {
      expect(() => parse(`${base}[memory]\ngeneric_share = ${bad}\n`)).toThrow(/memory\.generic_share/);
    }
  });

  test("speech is off without sections", () => {
    expect(parse(base).speech).toEqual({});
  });

  test("speech.stt enabled=false needs no fields", () => {
    const c = parse(`${base}[speech.stt]\nenabled = false\n[speech.tts]\nenabled = false\n`);
    expect(c.speech).toEqual({});
    expect(c.speech.stt).toBeUndefined();
    expect(c.speech.tts).toBeUndefined();
  });

  test("openai stt requires base_url and model", () => {
    expect(() => parse(`${base}[speech.stt]\nprovider = "openai"\nmodel = "whisper-large-v3"\n`)).toThrow(/speech\.stt\.base_url/);
    expect(() => parse(`${base}[speech.stt]\nprovider = "openai"\nbase_url = "http://nas:8000/v1"\n`)).toThrow(/speech\.stt\.model/);
    expect(() => parse(`${base}[speech.stt]\nprovider = "openai"\nbase_url = "ftp://nas:8000/v1"\nmodel = "m"\n`)).toThrow(/speech\.stt\.base_url/);
    const c = parse(`${base}[speech.stt]\nprovider = "openai"\nbase_url = "http://nas:8000/v1"\nmodel = "whisper-large-v3"\nlanguage = "zh"\napi_key_env = "STT_KEY"\n`, { STT_KEY: "sk" });
    expect(c.speech.stt).toEqual({
      provider: "openai",
      baseUrl: "http://nas:8000/v1",
      model: "whisper-large-v3",
      language: "zh",
      apiKey: "sk",
      timeoutMs: 60_000,
    });
  });

  test("elevenlabs defaults", () => {
    const c = parse(`${base}[speech.stt]\nprovider = "elevenlabs"\n[speech.tts]\nprovider = "elevenlabs"\nvoice = "v123"\n`, {
      ELEVENLABS_API_KEY: "el-key",
    });
    expect(c.speech.stt).toEqual({
      provider: "elevenlabs",
      baseUrl: "https://api.elevenlabs.io",
      model: "scribe_v2",
      apiKey: "el-key",
      timeoutMs: 60_000,
    });
    expect(c.speech.tts).toEqual({
      provider: "elevenlabs",
      baseUrl: "https://api.elevenlabs.io",
      model: "eleven_multilingual_v2",
      voice: "v123",
      extra: {},
      apiKey: "el-key",
      timeoutMs: 120_000,
      maxChars: 2000,
    });
  });

  test("elevenlabs tts requires voice", () => {
    expect(() => parse(`${base}[speech.tts]\nprovider = "elevenlabs"\n`)).toThrow(/speech\.tts\.voice/);
  });

  test("tts extra and limits", () => {
    const c = parse(
      `${base}[speech.stt]\nprovider = "openai"\nbase_url = "http://nas:8000/v1"\nmodel = "w"\n`
      + `[speech.tts]\nprovider = "openai"\nbase_url = "http://nas:8791/v1"\nmodel = "indextts-2"\nextra = { emo_text = "平静" }\n`,
    );
    expect(c.speech.stt?.timeoutMs).toBe(60_000);
    expect(c.speech.tts).toEqual({
      provider: "openai",
      baseUrl: "http://nas:8791/v1",
      model: "indextts-2",
      voice: "alloy",
      extra: { emo_text: "平静" },
      timeoutMs: 120_000,
      maxChars: 2000,
    });
    const custom = parse(
      `${base}[speech.tts]\nprovider = "openai"\nbase_url = "http://nas:8791/v1"\nmodel = "indextts-2"\nvoice = "felix"\ntimeout_seconds = 30\nmax_chars = 500\n`,
    );
    expect(custom.speech.tts?.voice).toBe("felix");
    expect(custom.speech.tts?.timeoutMs).toBe(30_000);
    expect(custom.speech.tts?.maxChars).toBe(500);
  });
});
