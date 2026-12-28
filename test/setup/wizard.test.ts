import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { parseConfig } from "../../src/config/load.ts";
import type { CancelReason, Prompts } from "../../src/models/login.ts";
import { collect, currentConfig, SETUP_SECTIONS, setup } from "../../src/setup/wizard.ts";

let dir: string;
let configFile: string;
const errors: string[] = [];
beforeEach(() => {
  errors.length = 0;
  dir = mkdtempSync(join(tmpdir(), "rho-wizard-"));
  configFile = join(dir, "config.toml");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OWNER = "900000000000000009";
const baseEnv = (): Record<string, string | undefined> => ({ HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: configFile, DISCORD_BOT_TOKEN: "tok" });
const mcpFile = () => join(dir, "xdg", "rho", "data", "agent", "mcp.json");

const ESC = Symbol("esc");
const multi = (values: string[]) => ({ __multi: values });
type MultiAnswer = { __multi: string[] };
type Answer = string | boolean | MultiAnswer | undefined | typeof ESC;
type Rule = [RegExp, Answer | Answer[]];
interface Asked { kind: string; message: string; options?: { value: string; label: string }[]; initial?: string | boolean | string[]; validate?: (v: string) => string | undefined }

/**
 * A scripted prompt surface. A prompt whose message matches a rule gets that answer (an array answers one prompt
 * at a time, then falls back to Enter); with no rule, it gets what Enter would give: the initial value, else the
 * first option. `undefined` as an answer is Ctrl+C (`quit`); `ESC` is Esc (`skip` section).
 */
function prompts(rules: Rule[] = []) {
  const asked: Asked[] = [];
  const infos: string[] = [];
  const notes: string[] = [];
  let reason: CancelReason = "quit";
  const queues = rules.map(([re, a]) => ({ re, a: Array.isArray(a) ? [...a] : a, list: Array.isArray(a) }));
  const answer = (a: Asked, enter: Answer): Answer => {
    asked.push(a);
    for (const r of queues) {
      if (!r.re.test(a.message)) continue;
      const picked: Answer = !r.list ? (r.a as Answer) : (r.a as Answer[]).length ? (r.a as Answer[]).shift()! : enter;
      if (picked === ESC) { reason = "skip"; return undefined; }
      if (picked === undefined) { reason = "quit"; return undefined; }
      return picked;
    }
    return enter;
  };
  const p: Prompts = {
    cancelReason: () => reason,
    async select(o) { return answer({ kind: "select", message: o.message, options: o.options, initial: o.initial }, o.initial ?? o.options[0]?.value) as string | undefined; },
    async multiselect(o) {
      const res = answer({ kind: "multiselect", message: o.message, options: o.options, initial: o.initial }, multi(o.initial ?? []));
      if (res === undefined) return undefined;
      return typeof res === "object" && "__multi" in res ? res.__multi : [];
    },
    async autocomplete(o) { return answer({ kind: "autocomplete", message: o.message, options: o.options, initial: o.initial }, o.initial ?? o.options[0]?.value) as string | undefined; },
    async text(o) { return answer({ kind: "text", message: o.message, initial: o.initial, ...(o.validate ? { validate: o.validate } : {}) }, o.initial ?? "") as string | undefined; },
    async secret(o) { return answer({ kind: "secret", message: o.message, ...(o.validate ? { validate: o.validate } : {}) }, "") as string | undefined; },
    info: (l) => infos.push(l),
    note: (l) => notes.push(l),
    async confirm(o) { return answer({ kind: "confirm", message: o.message, initial: o.initial }, o.initial ?? false) as boolean | undefined; },
  };
  return { p, asked, infos, notes, messages: () => asked.map((a) => a.message) };
}

interface FakeProvider { id: string; name: string; oauth?: boolean; keyLogin?: boolean; configured: boolean; models: { id: string; reasoning?: boolean }[] }
/** A fake ModelRuntime: just what the wizard calls, with a login that can be told to fail. */
function fakeRuntime(providers: FakeProvider[], o: { loginFails?: number } = {}) {
  const logins: string[] = [];
  let fails = o.loginFails ?? 0;
  const rt = {
    getProviders: () => providers.map((p) => ({ id: p.id, name: p.name, auth: p.oauth ? { oauth: {} } : { apiKey: {} } })),
    getProvider: (id: string) => {
      const p = providers.find((x) => x.id === id);
      if (!p) return undefined;
      return { id, auth: { ...(p.oauth ? { oauth: { name: "OAuth" } } : {}), apiKey: p.keyLogin ? { name: "Key", login: async () => ({}) } : { name: "Key" } } };
    },
    getModels: (id?: string) => (providers.find((p) => p.id === id)?.models ?? []).map((m) => ({ id: m.id, reasoning: m.reasoning ?? false })),
    getProviderAuthStatus: (id: string) => ({ configured: providers.find((p) => p.id === id)?.configured ?? false }),
    login: async (id: string) => {
      logins.push(id);
      if (fails > 0) { fails--; throw new Error("device code expired"); }
      const p = providers.find((x) => x.id === id);
      if (p) p.configured = true;
    },
  } as unknown as ModelRuntime;
  return { rt, logins };
}
const PROVIDERS = (): FakeProvider[] => [
  { id: "aaa", name: "Aaa", configured: true, models: [{ id: "x1" }] },
  { id: "acme", name: "Acme", configured: true, models: [{ id: "m1" }, { id: "m2" }, { id: "m3", reasoning: true }] },
  { id: "newco", name: "NewCo", oauth: true, configured: false, models: [{ id: "n1" }] },
  { id: "keyed", name: "Keyed", configured: false, models: [{ id: "k1" }] },
];

const io = (p: Prompts, extra: Record<string, unknown> = {}) => ({
  env: baseEnv(), prompts: p, stderr: (l: string) => errors.push(l), execPath: join(dir, "rho"), ...extra,
});
const writeConfig = (text: string) => writeFileSync(configFile, text);
const BASE = (roles = '[roles]\ndefault = "a/b"\nsmol = "@default"\n', extra = "") =>
  `[platforms.discord]\nenabled = true\ntoken_env = "DISCORD_BOT_TOKEN"\nowner_id = "${OWNER}"\nchannels = []\n${extra}${roles}`;
const ACME = '[roles]\ndefault = "acme/m1"\nsmol = "acme/m2"\n';
const parsed = (text: string) => parseConfig(text, baseEnv(), configFile);

describe("collect, without a terminal (--yes)", () => {
  test("an empty directory has no model to name, so --yes refuses instead of writing a broken file", async () => {
    const code = await setup(io(prompts().p), { interactive: false });
    expect(code).toBe(1);
    expect(errors.join(" ")).toContain("nothing to write yet");
    expect(existsSync(configFile)).toBe(false);
  });

  test("an existing config's values become the answers", async () => {
    writeConfig(BASE());
    const c = await collect(io(prompts().p), { interactive: false });
    const cfg = parsed(c!.config);
    expect(cfg.platforms.discord?.ownerId).toBe(OWNER);
    expect(cfg.roles.default?.model).toBe("a/b");
  });

  test("a second --yes run is byte-identical", async () => {
    writeConfig(BASE());
    const first = await collect(io(prompts().p), { interactive: false });
    expect(parsed(first!.config).search).toEqual({ provider: "duckduckgo" });
    writeFileSync(configFile, first!.config);
    const second = await collect(io(prompts().p), { interactive: false });
    expect(second!.config).toBe(first!.config);
    expect(second!.env).toBe(first!.env);
  });

  test("--yes preserves existing [search] settings and refuses invalid searxng without base_url", async () => {
    writeConfig(BASE(undefined, '[search]\nprovider = "off"\n'));
    const offRun = await collect(io(prompts().p), { interactive: false });
    expect(parsed(offRun!.config).search).toEqual({ provider: "off" });

    writeConfig(BASE(undefined, '[search]\nprovider = "searxng"\n'));
    const code = await setup(io(prompts().p), { interactive: false, section: "search" });
    expect(code).toBe(1);
    expect(errors.join(" ")).toContain("search.base_url");
  });

  test("a section the wizard does not ask about survives", async () => {
    writeConfig(BASE(undefined, "[runs]\nmax_turns = 3\n"));
    const c = await collect(io(prompts().p), { interactive: false });
    expect(c!.config).toContain("max_turns = 3");
  });

  test("a config that does not parse is refused, and nothing is written", async () => {
    writeConfig("allow = [");
    const code = await setup(io(prompts().p), { interactive: false });
    expect(code).toBe(1);
    expect(readFileSync(configFile, "utf8")).toBe("allow = [");
  });

  test("M9: with no bot token anywhere, the closing line says which variable to set", async () => {
    writeConfig(BASE());
    const s = prompts();
    const code = await setup({ ...io(s.p), env: { ...baseEnv(), DISCORD_BOT_TOKEN: undefined } }, { interactive: false });
    expect(code).toBe(0);
    expect(s.infos.join("\n")).toContain("Set DISCORD_BOT_TOKEN");
  });
});

describe("the interactive interview, without a runtime", () => {
  test("a full run writes the scripted answers and leaves timezone and approval untouched", async () => {
    writeConfig(BASE(undefined, '[general]\ntimezone = "Europe/Berlin"\n[approval]\nmode = "auto"\npolicy = "never touch prod"\n'));
    const s = prompts([[/Discord user ID/, "200000000000000001"], [/Channels/, "111, 222"]]);
    const cfg = parsed((await collect(io(s.p)))!.config);
    expect(cfg.platforms.discord?.ownerId).toBe("200000000000000001");
    expect(cfg.platforms.discord?.channels).toEqual(["111", "222"]);
    expect(cfg.timezone).toBe("Europe/Berlin");
    expect(cfg.approval.mode).toBe("auto");
    expect(cfg.approval.policy).toBe("never touch prod");
    const msgs = s.messages().join("\n");
    expect(msgs).not.toMatch(/Time zone|Who decides|Extra guidance/);
  });

  test("cancelling with Ctrl+C at each prompt writes nothing", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    for (const cancel of [/Which provider/, /default\?/, /Discord user ID/, /Channels/, /Environment variable holding/, /Web search provider/, /^MCP servers$/]) {
      writeConfig(BASE(ACME));
      const before = readFileSync(configFile, "utf8");
      const c = await collect(io(prompts([[cancel, undefined]]).p, { runtime: rt }));
      expect(c).toBeUndefined();
      expect(readFileSync(configFile, "utf8")).toBe(before);
      expect(existsSync(join(dir, ".env"))).toBe(false);
    }
  });

  test("I3: cancelling the bot token prompt cancels the wizard, and nothing is written", async () => {
    writeConfig(BASE());
    const before = readFileSync(configFile, "utf8");
    const s = prompts([[/Paste the bot token/, undefined]]);
    const code = await setup({ ...io(s.p), env: { ...baseEnv(), DISCORD_BOT_TOKEN: undefined } });
    expect(code).toBe(1);
    expect(s.infos).toContain("Nothing was written.");
    expect(readFileSync(configFile, "utf8")).toBe(before);
    expect(existsSync(join(dir, ".env"))).toBe(false);
  });

  test("a typed secret lands in .env, not in config.toml, and the secret prompt is asked as a secret", async () => {
    writeConfig(BASE());
    const s = prompts([[/Environment variable holding/, "MY_BOT_TOKEN"], [/Paste the bot token for MY_BOT_TOKEN/, "s3cret"]]);
    await setup(io(s.p));
    expect(readFileSync(join(dir, ".env"), "utf8")).toContain("MY_BOT_TOKEN=s3cret");
    expect(readFileSync(configFile, "utf8")).not.toContain("s3cret");
    expect(s.asked.find((a) => /Paste the bot token/.test(a.message))!.kind).toBe("secret");
    expect(statSync(join(dir, ".env")).mode & 0o777).toBe(0o600);
  });

  test("I2: a token that lives in .env is not asked for again, and Enter at the token prompt just leaves it for later", async () => {
    writeConfig(BASE());
    writeFileSync(join(dir, ".env"), "DISCORD_BOT_TOKEN=fromdotenv\n", { mode: 0o600 });
    const noToken = { ...baseEnv(), DISCORD_BOT_TOKEN: undefined };
    const a = prompts();
    expect(await setup({ ...io(a.p), env: noToken })).toBe(0);
    expect(a.messages().some((m) => /Paste the bot token/.test(m))).toBe(false);
    expect(readFileSync(join(dir, ".env"), "utf8")).toContain("DISCORD_BOT_TOKEN=fromdotenv");
    // Nowhere at all: Enter skips, the config is written, and the closing line names the variable.
    rmSync(join(dir, ".env"));
    const b = prompts();
    expect(await setup({ ...io(b.p), env: noToken })).toBe(0);
    expect(b.messages().some((m) => /Paste the bot token.*Enter/.test(m))).toBe(true);
    expect(b.infos.join("\n")).toContain("Set DISCORD_BOT_TOKEN");
    expect(readFileSync(join(dir, ".env"), "utf8")).not.toContain("DISCORD_BOT_TOKEN=");
  });

  test("I4: each text prompt validates in place", async () => {
    writeConfig(BASE());
    const s = prompts();
    await collect(io(s.p));
    const v = (re: RegExp) => s.asked.find((a) => re.test(a.message))!.validate!;
    expect(v(/Environment variable holding/)("my var")).toBeDefined();
    expect(v(/Channels/)("general")).toBeDefined();
    expect(v(/Channels/)("123, 456")).toBeUndefined();
    expect(v(/Discord user ID/)("12")).toBeDefined();
  });

  test("existing timezone and approval settings survive a full run untouched, and missing ones default on load", async () => {
    writeConfig(BASE(ACME, '[general]\ntimezone = "Asia/Tokyo"\n[approval]\nmode = "auto"\npolicy = "keep"\n'));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts();
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    const cfg = parsed(readFileSync(configFile, "utf8"));
    expect(cfg.timezone).toBe("Asia/Tokyo");
    expect(cfg.approval.mode).toBe("auto");
    expect(cfg.approval.policy).toBe("keep");
    // Fresh config without timezone or approval.mode loads with system timezone and "auto".
    rmSync(configFile);
    const fresh = prompts([[/Which provider/, "acme"], [/default\?/, "acme/m1"], [/small jobs/, "acme/m2"], [/Discord user ID/, OWNER]]);
    expect(await setup(io(fresh.p, { runtime: rt }))).toBe(0);
    const freshCfg = parsed(readFileSync(configFile, "utf8"));
    expect(freshCfg.approval.mode).toBe("auto");
    expect(freshCfg.timezone).toBeTruthy();
  });
});

describe("step 1, with a runtime", () => {
  test("C1/C2: Enter through every prompt leaves the config and .env byte-identical, with role tables intact", async () => {
    writeConfig(BASE(ACME + '[roles.reflect]\nmodel = "acme/m1"\nfallback = ["acme/m2"]\n'));
    writeFileSync(join(dir, ".env"), "# mine\nDISCORD_BOT_TOKEN=tok\n\nOTHER=1\n", { mode: 0o600 });
    const { rt } = fakeRuntime(PROVIDERS());
    const first = await collect(io(prompts().p, { runtime: rt }));
    writeFileSync(configFile, first!.config);
    const s = prompts();
    const second = await collect(io(s.p, { runtime: rt }));
    expect(s.messages()).toContain("Which provider should rho use?");
    expect(second!.config).toBe(first!.config);
    expect(second!.env).toBe("# mine\nDISCORD_BOT_TOKEN=tok\n\nOTHER=1\n");
    const cfg = parsed(second!.config);
    expect(cfg.roles.default?.model).toBe("acme/m1");
    expect(cfg.roles.smol?.model).toBe("acme/m2");
    expect(cfg.roles.reflect).toEqual({ model: "acme/m1", fallback: ["acme/m2"] });
  });

  test("C2: the provider starts on the one the default model is on, not the first alphabetically", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts();
    await collect(io(s.p, { runtime: rt }));
    expect(s.asked.find((a) => /Which provider/.test(a.message))!.initial).toBe("acme");
    expect(s.asked.find((a) => /default\?/.test(a.message))!.initial).toBe("acme/m1");
    expect(s.asked.find((a) => /small jobs/.test(a.message))!.initial).toBe("acme/m2");
  });

  test("a smol that is an alias is kept by Enter", async () => {
    writeConfig(BASE('[roles]\ndefault = "acme/m1"\nsmol = "@default"\n'));
    const { rt } = fakeRuntime(PROVIDERS());
    const c = await collect(io(prompts().p, { runtime: rt }));
    expect(parsed(c!.config).roles.smol?.model).toBe("@default");
  });

  test("a default that is a role reference is repaired by answering, and --yes refuses it", async () => {
    writeConfig(BASE('[roles]\ndefault = { model = "@smol", fallback = ["@smol", "acme/m2"] }\nsmol = "acme/m2"\n'));
    expect(await setup(io(prompts().p), { interactive: false })).toBe(1);
    expect(errors.join(" ")).toContain("no default model");
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/Which provider/, "acme"], [/default\?/, "acme/m1"]]);
    const c = await collect(io(s.p, { runtime: rt }));
    expect(s.asked.find((a) => /default\?/.test(a.message))!.options!.map((x) => x.value)).not.toContain("@smol");
    expect(parsed(c!.config).roles.default).toEqual({ model: "acme/m1", fallback: ["acme/m2"] });
    expect(parsed(c!.config).roles.smol?.model).toBe("acme/m2");
  });

  test("I6: changing the default keeps another role's fallback list", async () => {
    writeConfig(BASE(ACME + '[roles.reflect]\nmodel = "acme/m1"\nfallback = ["acme/m2"]\n'));
    const { rt } = fakeRuntime(PROVIDERS());
    const c = await collect(io(prompts([[/default\?/, "acme/m2"]]).p, { runtime: rt }));
    const cfg = parsed(c!.config);
    expect(cfg.roles.default?.model).toBe("acme/m2");
    expect(cfg.roles.reflect).toEqual({ model: "acme/m1", fallback: ["acme/m2"] });
  });

  test("I1/I7: a first run with no config: pick a provider and models, then the rest; mcp.json lands where serve reads", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Which provider/, "acme"], [/default\?/, "acme/m1"], [/small jobs/, "acme/m2"], [/Discord user ID/, OWNER],
      [/^MCP servers$/, ["add", "done"]], [/Add a server/, "docs: npx -y docs-mcp"],
    ]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    const text = readFileSync(configFile, "utf8");
    const cfg = parsed(text);
    expect(cfg.roles.default?.model).toBe("acme/m1");
    expect(cfg.roles.smol?.model).toBe("acme/m2");
    expect(cfg.roles.vision?.model).toBe("@default");
    expect(existsSync(join(dir, "data", "agent", "mcp.json"))).toBe(false);
    expect(JSON.parse(readFileSync(mcpFile(), "utf8")).mcpServers.docs).toEqual({ command: "npx", args: ["-y", "docs-mcp"] });
    expect(cfg.paths.dataDir).toBe(join(dir, "xdg", "rho", "data"));
  });

  test("I11: models are picked by typing to filter; a reasoning model then asks its thinking level separately", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/default\?/, "acme/m3"], [/Thinking level for acme\/m3/, "high"]]);
    const c = await collect(io(s.p, { runtime: rt }));
    expect(s.asked.find((a) => /default\?/.test(a.message))!.kind).toBe("autocomplete");
    expect(s.asked.find((a) => /default\?/.test(a.message))!.options!.map((o) => o.value)).toEqual(["acme/m1", "acme/m2", "acme/m3"]);
    expect(s.asked.find((a) => /Thinking level/.test(a.message))!.kind).toBe("select");
    expect(parsed(c!.config).roles.default?.model).toBe("acme/m3:high");
    // A plain model asks no level.
    const t = prompts();
    await collect(io(t.p, { runtime: rt }));
    expect(t.messages().some((m) => /Thinking level/.test(m))).toBe(false);
  });

  test("I12: a custom endpoint for an id pi does not know is written with its api, key variable and model table", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Which provider/, "__custom__"], [/An id for this provider/, "myllm"], [/Base URL/, "http://localhost:11434/v1"],
      [/Which API/, "openai-completions"], [/Environment variable holding its API key/, "MYLLM_KEY"], [/Paste the API key/, "k-123"],
      [/Model id on/, "qwen3:32b"],
    ]);
    const c = await collect(io(s.p, { runtime: rt }));
    const cfg = parsed(c!.config);
    expect(cfg.providers.myllm).toEqual({ baseUrl: "http://localhost:11434/v1", api: "openai-completions", apiKeyEnv: "MYLLM_KEY" });
    expect(cfg.models["myllm/qwen3:32b"]).toEqual({});
    expect(cfg.roles.default?.model).toBe("myllm/qwen3:32b");
    expect(c!.env).toContain("MYLLM_KEY=k-123");
    expect(c!.config).not.toContain("k-123");
  });

  test("I12: a custom endpoint for a known provider needs no api; refusing the question leaves [providers] alone", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/custom endpoint for Acme/, true], [/Base URL/, "https://relay.example.com/v1"]]);
    const cfg = parsed((await collect(io(s.p, { runtime: rt })))!.config);
    expect(cfg.providers.acme).toEqual({ baseUrl: "https://relay.example.com/v1" });
    expect(s.messages().some((m) => /Which API/.test(m))).toBe(false);
    const none = parsed((await collect(io(prompts().p, { runtime: rt })))!.config);
    expect(none.providers).toEqual({});
  });

  test("I12: the other roles can be set, and a table role keeps its fallback", async () => {
    writeConfig(BASE(ACME + '[roles.vision]\nmodel = "@default"\nfallback = ["acme/m2"]\n'));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/Set the other roles/, true], [/vision role/, "acme/m2"], [/Model for the compact role$/, "__type__"], [/Model for the compact role \(/, "acme/m3"]]);
    const cfg = parsed((await collect(io(s.p, { runtime: rt })))!.config);
    expect(cfg.roles.vision).toEqual({ model: "acme/m2", fallback: ["acme/m2"] });
    expect(cfg.roles.compact?.model).toBe("acme/m3");
  });

  test("I13: a config with only [discord] is completed, not refused", async () => {
    writeConfig(`[discord]\ntoken_env = "DISCORD_BOT_TOKEN"\nowner_id = "${OWNER}"\n`);
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/Which provider/, "acme"], [/default\?/, "acme/m1"]]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    expect(parsed(readFileSync(configFile, "utf8")).roles.default?.model).toBe("acme/m1");
  });

  test("a bad time zone or approval mode (moved out of setup) is refused before any question", async () => {
    writeConfig(BASE(ACME, '[general]\ntimezone = "Europe/Londn"\n'));
    const s = prompts();
    expect(await setup(io(s.p))).toBe(1);
    expect(errors.join(" ")).toContain("general.timezone");
    expect(s.asked.length).toBe(0);
    errors.length = 0;
    writeConfig(BASE(ACME, '[approval]\nmode = "yolo"\n'));
    expect(await setup(io(s.p))).toBe(1);
    expect(errors.join(" ")).toContain("approval.mode");
  });

  test("I13: a value the wizard does not ask about is still refused, with its message", async () => {
    writeConfig(BASE(ACME, '[runs]\nmax_turns = "lots"\n'));
    const s = prompts();
    expect(await setup(io(s.p))).toBe(1);
    expect(errors.join(" ")).toContain("runs.max_turns");
    expect(s.asked.length).toBe(0);
  });
});

describe("login", () => {
  test("a provider without credentials logs in through the runtime, then asks the models", async () => {
    const { rt, logins } = fakeRuntime(PROVIDERS());
    const s = prompts([[/Discord user ID/, OWNER], [/Which provider/, "newco"], [/default\?/, "newco/n1"]]);
    const c = await collect(io(s.p, { runtime: rt }));
    expect(logins).toEqual(["newco"]);
    expect(parsed(c!.config).roles.default?.model).toBe("newco/n1");
  });

  test("I14: a failed login offers Try again, API key, Skip; Try again re-runs the login", async () => {
    const { rt, logins } = fakeRuntime(PROVIDERS(), { loginFails: 1 });
    const s = prompts([[/Discord user ID/, OWNER], [/Which provider/, "newco"], [/not signed in/, "retry"], [/default\?/, "newco/n1"]]);
    await collect(io(s.p, { runtime: rt }));
    expect(s.asked.find((a) => /not signed in/.test(a.message))!.options!.map((o) => o.label)).toEqual(["Try again", "Use an API key instead", "Skip"]);
    expect(logins).toEqual(["newco", "newco"]);
  });

  test("I14: Use an API key stores the key in .env under a validated variable name", async () => {
    const { rt } = fakeRuntime(PROVIDERS(), { loginFails: 1 });
    const s = prompts([[/Discord user ID/, OWNER], [/Which provider/, "newco"], [/not signed in/, "key"], [/Environment variable to store/, "NEWCO_API_KEY"], [/Paste NewCo's API key/, "sk-9"], [/default\?/, "newco/n1"]]);
    const c = await collect(io(s.p, { runtime: rt }));
    expect(c!.env).toContain("NEWCO_API_KEY=sk-9");
    expect(parsed(c!.config).providers.newco).toEqual({ apiKeyEnv: "NEWCO_API_KEY" });
    expect(c!.config).not.toContain("sk-9");
    const v = s.asked.find((a) => /Paste NewCo's API key/.test(a.message))!.validate!;
    expect(v("")).toBeDefined();
    expect(s.asked.find((a) => /Environment variable to store/.test(a.message))!.validate!("my var")).toBeDefined();
  });

  test("I14: Skip says plainly that serve needs the key, and the wizard goes on", async () => {
    const { rt } = fakeRuntime(PROVIDERS(), { loginFails: 5 });
    const s = prompts([[/Discord user ID/, OWNER], [/Which provider/, "newco"], [/not signed in/, "skip"], [/default\?/, "newco/n1"]]);
    const c = await collect(io(s.p, { runtime: rt }));
    expect(s.notes.join("\n")).toMatch(/rho serve will not start until its API key is in \.env/);
    expect(c).toBeDefined();
  });

  test("a provider with no interactive login asks for an API key", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/Discord user ID/, OWNER], [/Which provider/, "keyed"], [/Paste Keyed's API key/, "kk"], [/default\?/, "keyed/k1"]]);
    const c = await collect(io(s.p, { runtime: rt }));
    expect(c!.env).toContain("KEYED_API_KEY=kk");
  });

  test("cancelling the failure menu cancels the wizard", async () => {
    const { rt } = fakeRuntime(PROVIDERS(), { loginFails: 5 });
    const code = await setup(io(prompts([[/Discord user ID/, OWNER], [/Which provider/, "newco"], [/not signed in/, undefined]]).p, { runtime: rt }));
    expect(code).toBe(1);
    expect(existsSync(configFile)).toBe(false);
  });
});

describe("MCP servers", () => {
  const withServers = (extra = "") => {
    mkdirSync(join(dir, "xdg", "rho", "data", "agent"), { recursive: true });
    writeFileSync(mcpFile(), JSON.stringify({ other: 1, mcpServers: { docs: { command: "npx", args: ["a"], env: { K: "v" } }, old: { command: "old" } } }));
    writeConfig(BASE(undefined, `${extra}`));
  };
  test("I12: removing a server drops it from mcp.json; other keys survive", async () => {
    mkdirSync(join(dir, "xdg", "rho", "data", "agent"), { recursive: true });
    writeFileSync(mcpFile(), JSON.stringify({ other: 1, mcpServers: { docs: { command: "npx" }, old: { command: "old" } } }));
    writeConfig(BASE('[roles]\ndefault = "a/b"\n[approval]\nmode = "ask"\n'));
    const s = prompts([[/^MCP servers$/, ["remove", "done"]], [/Remove which/, "docs"], [/Remove docs/, true]]);
    expect(await setup(io(s.p))).toBe(0);
    const mcp = JSON.parse(readFileSync(mcpFile(), "utf8"));
    expect(Object.keys(mcp.mcpServers)).toEqual(["old"]);
    expect(mcp.other).toBe(1);
    expect(s.infos.some((l) => l.includes("docs, old"))).toBe(true);
  });

  test("adds HTTPS and stdio servers with env vars (masked secret or existing), and asks no trust or exposure", async () => {
    writeConfig(BASE());
    const { p, asked, messages } = prompts([
      [/^MCP servers$/, ["add", "add", "done"]],
      [/Add a server/, ["remote: https://mcp.example.com/mcp", "gh: npx -y gh-mcp"]],
      [/Environment variables remote needs/, ""],
      [/Environment variables gh needs/, "GITHUB_TOKEN, DISCORD_BOT_TOKEN"],
      [/Paste value for GITHUB_TOKEN/, "ghp-secret"],
    ]);
    expect(await setup({ ...io(p) }, { section: "mcp" })).toBe(0);
    const mcp = JSON.parse(readFileSync(mcpFile(), "utf8"));
    expect(mcp.mcpServers.remote).toEqual({ url: "https://mcp.example.com/mcp" });
    expect(mcp.mcpServers.gh).toEqual({
      command: "npx",
      args: ["-y", "gh-mcp"],
      env: { GITHUB_TOKEN: "${GITHUB_TOKEN}", DISCORD_BOT_TOKEN: "${DISCORD_BOT_TOKEN}" },
    });
    expect(readFileSync(join(dir, ".env"), "utf8")).toContain("GITHUB_TOKEN=ghp-secret");
    // DISCORD_BOT_TOKEN is already set in baseEnv(), so setup reuses it without asking.
    expect(asked.some((a) => /DISCORD_BOT_TOKEN/.test(a.message) && a.kind === "secret")).toBe(false);
    expect(asked.find((a) => /Paste value for GITHUB_TOKEN/.test(a.message))!.kind).toBe("secret");
    expect(messages().join("\n")).not.toMatch(/trust|exposure/i);
  });

  test("M6: a same-name server is replaced only after asking, and keeps its other settings", async () => {
    withServers();
    const no = prompts([[/^MCP servers$/, ["add", "done"]], [/Add a server/, "docs: other-cmd x"], [/already exists/, false]]);
    expect(await collect(io(no.p))).toMatchObject({ config: expect.any(String) });
    const before = readFileSync(mcpFile(), "utf8");
    const s = prompts([[/^MCP servers$/, ["add", "done"]], [/Add a server/, "docs: other-cmd x"], [/already exists/, true]]);
    await setup(io(s.p));
    const mcp = JSON.parse(readFileSync(mcpFile(), "utf8"));
    expect(mcp.mcpServers.docs).toEqual({ command: "other-cmd", args: ["x"], env: { K: "v" } });
    expect(readFileSync(mcpFile(), "utf8")).not.toBe(before);
  });

  test("an unparsable line is refused with a note and asked again", async () => {
    writeConfig(BASE());
    const s = prompts([[/^MCP servers$/, ["add", "done"]], [/Add a server/, ["nonsense", ""]]]);
    const c = await collect(io(s.p));
    expect(s.notes.join(" ")).toContain("not `name: command args`");
    expect(c!.mcp).toBeUndefined();
  });

  test("handles BOM in mcp.json, prevents namespace collision, strips stale transport fields on replace, and avoids spurious secret prompts for aliased env", async () => {
    mkdirSync(join(dir, "xdg", "rho", "data", "agent"), { recursive: true });
    writeFileSync(mcpFile(), "\uFEFF" + JSON.stringify({
      mcpServers: {
        docs_v1: { command: "npx", args: ["-y", "d"], type: "stdio", cwd: "/tmp", env: { K: "${OTHER}" } },
      },
    }));
    writeConfig(BASE());
    const { p, notes, asked } = prompts([
      [/^MCP servers$/, ["add", "add", "done"]],
      [/Add a server/, ["docs-v1: https://x/mcp", "docs_v1: https://x/mcp"]],
      [/already exists/, true],
      [/Environment variables docs_v1 needs/, "K"],
    ]);
    expect(await setup(io(p), { section: "mcp" })).toBe(0);
    expect(notes.join(" ")).toContain("conflicts with configured server");
    expect(asked.some((a) => a.kind === "secret" && /Paste value for K/.test(a.message))).toBe(false);
    const mcp = JSON.parse(readFileSync(mcpFile(), "utf8"));
    expect(mcp.mcpServers.docs_v1).toEqual({ url: "https://x/mcp", env: { K: "${OTHER}" } });
  });

  test("I8: a bad mcp.json is refused before any question, and no file is touched", async () => {
    mkdirSync(join(dir, "xdg", "rho", "data", "agent"), { recursive: true });
    writeFileSync(mcpFile(), "{ not json");
    writeConfig(BASE());
    const before = readFileSync(configFile, "utf8");
    const s = prompts();
    expect(await setup(io(s.p))).toBe(1);
    expect(errors.join(" ")).toMatch(/mcp\.json is not valid JSON/);
    expect(s.asked.length).toBe(0);
    expect(readFileSync(configFile, "utf8")).toBe(before);
    expect(readFileSync(mcpFile(), "utf8")).toBe("{ not json");
  });
});

describe("symlinks", () => {
  test("I9: a symlinked .env stays a link and the shared file is updated, not copied", async () => {
    writeConfig(BASE());
    mkdirSync(join(dir, "other"));
    writeFileSync(join(dir, "other", "shared.env"), "OTHER_PROJECT_KEY=abc\n", { mode: 0o600 });
    symlinkSync(join(dir, "other", "shared.env"), join(dir, ".env"));
    const s = prompts([[/Environment variable holding/, "NEW_TOKEN"], [/Paste the bot token for NEW_TOKEN/, "tok2"]]);
    expect(await setup(io(s.p))).toBe(0);
    expect(lstatSync(join(dir, ".env")).isSymbolicLink()).toBe(true);
    const shared = readFileSync(join(dir, "other", "shared.env"), "utf8");
    expect(shared).toContain("OTHER_PROJECT_KEY=abc");
    expect(shared).toContain("NEW_TOKEN=tok2");
    expect(s.infos.join("\n")).toContain(join(dir, "other", "shared.env"));
  });
});

describe("currentConfig", () => {
  test("reads the paths and providers even when the roles are missing", () => {
    const { cfg } = currentConfig('[general]\ndata_dir = "/d"\n[providers.x]\nbase_url = "http://h"\napi = "openai-completions"\n', baseEnv(), configFile);
    expect(cfg.paths.dataDir).toBe("/d");
    expect(cfg.providers.x?.baseUrl).toBe("http://h");
  });
  test("a missing file gives the default data dir", () => {
    expect(currentConfig(undefined, baseEnv(), configFile).cfg.paths.dataDir).toBe(join(dir, "xdg", "rho", "data"));
  });
});

describe("a config directory is created when missing", () => {
  test("setup writes into a directory that does not exist yet", async () => {
    const nested = join(dir, "a", "b", "config.toml");
    const env = { HOME: dir, XDG_DATA_HOME: join(dir, "xdg"), RHO_CONFIG: nested, DISCORD_BOT_TOKEN: "t" };
    const code = await setup({ env, prompts: prompts().p, stderr: () => {} }, { interactive: false });
    // No config there yet and no model to name: refused, and nothing is created.
    expect(code).toBe(1);
    expect(existsSync(nested)).toBe(false);
    // With a config to read, the files are written beside it.
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    writeFileSync(nested, BASE());
    expect(await setup({ env, prompts: prompts().p, stderr: () => {} }, { interactive: false })).toBe(0);
    expect(existsSync(join(dir, "a", "b", ".env"))).toBe(true);
  });
});

describe("v3 setup sections and Esc vs Ctrl+C", () => {
  test("sections run in order (provider, platform, search, mcp) and never ask removed questions", async () => {
    expect(SETUP_SECTIONS).toEqual(["provider", "platform", "search", "mcp"]);
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts();
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    const msgs = s.messages();
    const providerIdx = msgs.findIndex((m) => /Which provider/.test(m));
    const platformIdx = msgs.findIndex((m) => /Your Discord user ID/.test(m));
    const searchIdx = msgs.findIndex((m) => /Web search provider/.test(m));
    const mcpIdx = msgs.findIndex((m) => /^MCP servers$/.test(m));
    expect(providerIdx).toBeGreaterThanOrEqual(0);
    expect(platformIdx).toBeGreaterThan(providerIdx);
    expect(searchIdx).toBeGreaterThan(platformIdx);
    expect(mcpIdx).toBeGreaterThan(searchIdx);
    expect(msgs.join("\n")).not.toMatch(/Time zone|Who decides|Extra guidance/);
    expect(parsed(readFileSync(configFile, "utf8")).search).toEqual({ provider: "duckduckgo" });
  });

  test("search section defaults to current value else duckduckgo, stores API keys in .env, handles searxng, and drops edits on Esc", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());

    const askDuck = prompts();
    await collect(io(askDuck.p, { runtime: rt }), { section: "search" });
    const sel = askDuck.asked.find((a) => /Web search provider/.test(a.message))!;
    expect(sel.options!.map((o) => o.value)).toEqual(["brave", "searxng", "tavily", "exa", "duckduckgo", "off"]);
    expect(sel.initial).toBe("duckduckgo");

    const sBrave = prompts([
      [/Web search provider/, "brave"],
      [/Environment variable holding the Brave API key/, "MY_BRAVE_KEY"],
      [/Paste the API key for MY_BRAVE_KEY/, "bs-secret"],
    ]);
    expect(await setup(io(sBrave.p), { section: "search" })).toBe(0);
    expect(readFileSync(join(dir, ".env"), "utf8")).toContain("MY_BRAVE_KEY=bs-secret");
    expect(readFileSync(configFile, "utf8")).not.toContain("bs-secret");
    expect(parsed(readFileSync(configFile, "utf8")).search).toEqual({ provider: "brave", apiKeyEnv: "MY_BRAVE_KEY" });

    // When the search secret is already in .env, re-running skips prompting for the secret again.
    const sAlreadySet = prompts([[/Web search provider/, "brave"]]);
    await collect(io(sAlreadySet.p), { section: "search" });
    expect(sAlreadySet.messages().some((m) => /Paste the API key/.test(m))).toBe(false);
    expect(sAlreadySet.asked.find((a) => /Brave API key/.test(a.message))!.initial).toBe("MY_BRAVE_KEY");

    // Switching from brave to tavily defaults key env to TAVILY_API_KEY, not MY_BRAVE_KEY; pressing Esc on secret drops edits.
    const sEsc = prompts([
      [/Web search provider/, "tavily"],
      [/Environment variable holding the Tavily API key/, "CUSTOM_TAVILY"],
      [/Paste the API key for CUSTOM_TAVILY/, ESC],
    ]);
    expect(await setup(io(sEsc.p), { section: "search" })).toBe(0);
    expect(sEsc.asked.find((a) => /Tavily API key/.test(a.message))!.initial).toBe("TAVILY_API_KEY");
    expect(readFileSync(join(dir, ".env"), "utf8")).not.toContain("CUSTOM_TAVILY");
    expect(parsed(readFileSync(configFile, "utf8")).search).toEqual({ provider: "brave", apiKeyEnv: "MY_BRAVE_KEY" });

    // Switching to searxng clears stale api_key_env and stores base_url.
    const sSearx = prompts([
      [/Web search provider/, "searxng"],
      [/SearXNG base URL/, "http://127.0.0.1:8080"],
    ]);
    expect(await setup(io(sSearx.p), { section: "search" })).toBe(0);
    expect(parsed(readFileSync(configFile, "utf8")).search).toEqual({ provider: "searxng", baseUrl: "http://127.0.0.1:8080" });
    expect(sSearx.asked.find((a) => /SearXNG base URL/.test(a.message))!.validate!("ftp://bad")).toBeDefined();

    // Switching to off removes stale base_url.
    const sOff = prompts([[/Web search provider/, "off"]]);
    expect(await setup(io(sOff.p), { section: "search" })).toBe(0);
    expect(parsed(readFileSync(configFile, "utf8")).search).toEqual({ provider: "off" });

    // Invalid [search] in config.toml is repaired when running setup rather than refused upfront.
    writeConfig(BASE(ACME, '[search]\nprovider = "searxng"\n'));
    const repair = prompts([[/Web search provider/, "duckduckgo"]]);
    expect(await setup(io(repair.p), { section: "search" })).toBe(0);
    expect(parsed(readFileSync(configFile, "utf8")).search).toEqual({ provider: "duckduckgo" });
  });

  test("Esc in the middle of provider drops provider answers (keeping [providers]/[models]/[roles] identical) while writing other sections", async () => {
    writeConfig(BASE(ACME));
    const first = await collect(io(prompts().p, { interactive: false }));
    writeFileSync(configFile, first!.config);
    const before = readFileSync(configFile, "utf8");
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Which provider/, "__custom__"],
      [/An id for this provider/, "local"],
      [/Base URL/, "http://localhost:11434/v1"],
      [/Which API/, "openai-completions"],
      [/Environment variable holding its API key/, "LOCAL_KEY"],
      [/Paste the API key/, "sk-drop"],
      [/Model id on/, "qwen3"],
      [/Model for the small jobs/, ESC],
      [/Your Discord user ID/, "200000000000000002"],
      [/^MCP servers$/, ["add", "done"]],
      [/Add a server/, "docs: npx -y docs-mcp"],
    ]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    const after = readFileSync(configFile, "utf8");
    const cfg = parsed(after);
    expect(cfg.providers).toEqual({});
    expect(cfg.models).toEqual({});
    expect(cfg.roles).toEqual(parsed(before).roles);
    expect(cfg.platforms.discord?.ownerId).toBe("200000000000000002");
    expect(readFileSync(join(dir, ".env"), "utf8")).not.toContain("LOCAL_KEY");
    expect(JSON.parse(readFileSync(mcpFile(), "utf8")).mcpServers.docs).toEqual({ command: "npx", args: ["-y", "docs-mcp"] });
  });

  test("Esc in the middle of platform drops platform answers while writing other sections", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/default\?/, "acme/m2"],
      [/Your Discord user ID/, "200000000000000009"],
      [/Channels/, "999"],
      [/Environment variable holding/, ESC],
    ]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    const cfg = parsed(readFileSync(configFile, "utf8"));
    expect(cfg.roles.default?.model).toBe("acme/m2");
    expect(cfg.platforms.discord?.ownerId).toBe(OWNER);
    expect(cfg.platforms.discord?.channels).toEqual([]);
  });

  test("Esc in the middle of mcp drops mcp and secret edits while writing other sections", async () => {
    mkdirSync(join(dir, "xdg", "rho", "data", "agent"), { recursive: true });
    const origMcp = JSON.stringify({ mcpServers: { old: { command: "old" } } }, null, 2) + "\n";
    writeFileSync(mcpFile(), origMcp);
    writeConfig(BASE(ACME, '[approval]\nmode = "ask"\n'));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Your Discord user ID/, "200000000000000003"],
      [/^MCP servers$/, ["add", "add"]],
      [/Add a server/, ["docs: npx -y docs-mcp", ESC]],
      [/Environment variables docs needs/, "SECRET_A"],
      [/Paste value for SECRET_A/, "sec-val"],
    ]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    const cfg = parsed(readFileSync(configFile, "utf8"));
    expect(cfg.platforms.discord?.ownerId).toBe("200000000000000003");
    expect(readFileSync(mcpFile(), "utf8")).toBe(origMcp);
    expect(readFileSync(join(dir, ".env"), "utf8")).not.toContain("SECRET_A");
  });

  test("first setup skipping section 1 with Esc ends normally without extra warning, and rho's config check then says roles.default is required", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Which provider/, ESC],
      [/Which messaging platforms/, multi(["discord"])],
      [/Your Discord user ID/, OWNER],
    ]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    expect(errors).toEqual([]);
    const text = readFileSync(configFile, "utf8");
    expect(text).toContain(OWNER);
    expect(() => parsed(text)).toThrow("roles.default is required");
  });

  test("Esc skipping every section writes nothing and returns 0", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Which provider/, ESC],
      [/Which messaging platforms/, ESC],
      [/Web search provider/, ESC],
      [/^MCP servers$/, ESC],
    ]);
    expect(await setup(io(s.p, { runtime: rt }))).toBe(0);
    expect(existsSync(configFile)).toBe(false);
    expect(s.infos).toContain("Nothing was written.");
  });

  test("Esc during provider login skips provider section; Ctrl+C during login quits and writes nothing", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    (rt as any).login = async (_id: string, _type: string, inter: { prompt(p: { type: string; message: string }): Promise<string> }) => {
      await inter.prompt({ type: "text", message: "Paste code" });
    };
    const escLogin = prompts([
      [/Which provider/, "newco"],
      [/Paste code/, ESC],
      [/Which messaging platforms/, multi(["discord"])],
      [/Your Discord user ID/, OWNER],
    ]);
    expect(await setup(io(escLogin.p, { runtime: rt }))).toBe(0);
    expect(existsSync(configFile)).toBe(true);
    expect(escLogin.messages()).not.toContain("NewCo is not signed in. What now?");

    rmSync(configFile);
    const ctrlcLogin = prompts([
      [/Which provider/, "newco"],
      [/Paste code/, undefined],
    ]);
    expect(await setup(io(ctrlcLogin.p, { runtime: rt }))).toBe(1);
    expect(existsSync(configFile)).toBe(false);
  });

  test("single-section platform asks only the platform questions and leaves roles untouched", async () => {
    writeConfig(BASE(ACME));
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([[/Your Discord user ID/, "200000000000000007"]]);
    expect(await setup(io(s.p, { runtime: rt }), { section: "platform" })).toBe(0);
    expect(s.messages()).toEqual([
      "Which messaging platforms do you want to configure?",
      "Your Discord user ID (the only account rho answers)",
      "Channels rho answers without being mentioned (IDs, comma separated; empty for none)",
      'Home channel for rho notices ("dm", a channel ID, or empty for none)',
      "Environment variable holding the bot token",
    ]);
    const cfg = parsed(readFileSync(configFile, "utf8"));
    expect(cfg.platforms.discord?.ownerId).toBe("200000000000000007");
    expect(cfg.roles.default?.model).toBe("acme/m1");
  });

  test("v7 Plan 1: multi-select pre-checks Discord, removing asks confirmation, and legacy [discord] migrates with and without --yes", async () => {
    // 1. Legacy [discord] migrates under --yes.
    writeConfig(`[discord]\ntoken_env = "DISCORD_BOT_TOKEN"\nowner_id = "${OWNER}"\nchannels = ["111"]\n${ACME}`);
    const sYes = prompts();
    expect(await setup(io(sYes.p), { interactive: false })).toBe(0);
    expect(sYes.infos).toContain("Moved [discord] to [platforms.discord].");
    const migratedText = readFileSync(configFile, "utf8");
    expect(migratedText).toContain("[platforms.discord]");
    expect(migratedText).not.toContain("\n[discord]\n");
    expect(parsed(migratedText).platforms.discord?.ownerId).toBe(OWNER);

    // 2. Legacy [discord] migrates interactively and pre-checks Discord in multi-select.
    writeConfig(`[discord]\ntoken_env = "DISCORD_BOT_TOKEN"\nowner_id = "${OWNER}"\n${ACME}`);
    const sInt = prompts([[/Home channel/, "dm"]]);
    expect(await setup(io(sInt.p), { section: "platform" })).toBe(0);
    expect(sInt.infos).toContain("Moved [discord] to [platforms.discord].");
    expect(sInt.asked[0]!.initial).toEqual(["discord"]);
    expect(parsed(readFileSync(configFile, "utf8")).platforms.discord?.homeChannel).toBe("dm");

    // 3. Unchecking Discord asks before removing; Yes removes [platforms.discord].
    const sRm = prompts([
      [/Which messaging platforms/, multi([])],
      [/Remove \[platforms\.discord\]/, true],
    ]);
    expect(await setup(io(sRm.p), { section: "platform" })).toBe(0);
    expect(parsed(readFileSync(configFile, "utf8")).platforms.discord).toBeUndefined();
  });

  test("provider step offers an optional fallback model for default from configured providers", async () => {
    const { rt } = fakeRuntime(PROVIDERS());
    const s = prompts([
      [/Which provider/, "acme"],
      [/default\?/, "acme/m1"],
      [/Optional fallback model/, "acme/m2"],
      [/small jobs/, "acme/m2"],
    ]);
    const res = await collect(io(s.p, { runtime: rt }), { section: "provider" });
    expect(res).toBeDefined();
    const cfg = parsed(res!.config);
    expect(cfg.roles.default?.model).toBe("acme/m1");
    expect(cfg.roles.default?.fallback).toEqual(["acme/m2"]);
  });

  test("v7 Plans 2-4: setup configures Telegram, Slack (prints manifest) and Matrix (password login writes deviceId, never password), and Esc skips only one platform", async () => {
    writeConfig(ACME);
    const fakeHs = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/_matrix/client/versions") return Response.json({ versions: ["v1.11"] });
        if (url.pathname === "/_matrix/client/v3/login") {
          return Response.json({ access_token: "mx-login-tok", user_id: "@rho:ex", device_id: "MXDEV9" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const hsUrl = fakeHs.url.toString().replace(/\/$/, "");
      const s = prompts([
        [/Which messaging platforms/, multi(["discord", "telegram", "slack", "matrix"])],
        // Skip Discord with Esc; Telegram, Slack and Matrix still run.
        [/Your Discord user ID/, ESC],
        // Telegram
        [/Your Telegram user ID/, "123456"],
        [/Telegram chat IDs/, "-100999"],
        [/Paste the Telegram bot token/, "tg-tok-1"],
        // Slack
        [/Paste the Slack bot token/, "xoxb-1"],
        [/Paste the Slack app-level token/, "xapp-1"],
        [/Your Slack member ID/, "U01234"],
        [/Slack channel IDs/, "C01234"],
        // Matrix via password login
        [/Matrix homeserver URL/, hsUrl],
        [/How should rho authenticate/, "password"],
        [/Matrix bot username/, "@rho:ex"],
        [/Matrix bot password/, "never-save-this-password"],
        [/Your Matrix user ID/, "@you:ex"],
        [/Matrix rooms/, "!room1:ex"],
      ]);
      expect(await setup(io(s.p), { section: "platform" })).toBe(0);
      expect(s.infos.some((l) => l.includes('"socket_mode_enabled": true'))).toBe(true);
      expect(s.infos.some((l) => l.includes("Skipped Discord."))).toBe(true);

      const envText = readFileSync(join(dir, ".env"), "utf8");
      expect(envText).toContain("TELEGRAM_BOT_TOKEN=tg-tok-1");
      expect(envText).toContain("SLACK_BOT_TOKEN=xoxb-1");
      expect(envText).toContain("SLACK_APP_TOKEN=xapp-1");
      expect(envText).toContain("MATRIX_ACCESS_TOKEN=mx-login-tok");
      expect(envText).not.toContain("never-save-this-password");

      const cfgText = readFileSync(configFile, "utf8");
      expect(cfgText).not.toContain("never-save-this-password");
      const cfg = parseConfig(cfgText, {
        ...baseEnv(),
        TELEGRAM_BOT_TOKEN: "tg-tok-1",
        SLACK_BOT_TOKEN: "xoxb-1",
        SLACK_APP_TOKEN: "xapp-1",
        MATRIX_ACCESS_TOKEN: "mx-login-tok",
      }, configFile);
      expect(cfg.platforms.discord).toBeUndefined();
      expect(cfg.platforms.telegram).toMatchObject({ ownerId: "123456", chats: ["-100999"], homeChannel: "dm" });
      expect(cfg.platforms.slack).toMatchObject({ ownerId: "U01234", channels: ["C01234"], homeChannel: "dm" });
      expect(cfg.platforms.matrix).toMatchObject({ homeserver: hsUrl, ownerId: "@you:ex", rooms: ["!room1:ex"], homeChannel: "dm" });

      const mxState = JSON.parse(readFileSync(join(dir, "xdg", "rho", "data", "matrix", "state.json"), "utf8")) as { userId: string; deviceId: string };
      expect(mxState).toEqual({ userId: "@rho:ex", deviceId: "MXDEV9" });
    } finally {
      fakeHs.stop(true);
    }
  });

  test("QQ setup preserves an omitted home channel on interactive and --yes reruns", async () => {
    writeConfig(`${ACME}\n[platforms.qq]\nenabled = true\napp_id = "app/openid+"\napp_secret_env = "QQ_APP_SECRET"\nowner_id = "owner/openid+"\ngroup_owner_ids = []\ngroups = []\n`);
    const env = { ...baseEnv(), QQ_APP_SECRET: "qq-wizard-secret" };

    for (const interactive of [true, false]) {
      const s = prompts([[/Which messaging platforms/, multi(["qq"])]]);
      expect(await setup({ ...io(s.p), env }, { section: "platform", interactive })).toBe(0);
      const cfg = parseConfig(readFileSync(configFile, "utf8"), env, configFile);
      expect(cfg.platforms.qq).toMatchObject({ appId: "app/openid+", ownerId: "owner/openid+" });
      expect(cfg.platforms.qq).not.toHaveProperty("homeChannel");
    }
  });

  test("QQ setup accepts an empty owner openid and leaves owner_id out with no home channel", async () => {
    writeConfig(ACME);
    const s = prompts([
      [/Which messaging platforms/, multi(["qq"])],
      [/QQ bot AppID/, "app-1"],
      [/Your QQ C2C user_openid/, ""],
      [/Your QQ group member_openids/, ""],
      [/QQ group openids rho answers/, ""],
      [/Home channel for rho notices/, ""],
      [/Environment variable holding the QQ AppSecret/, "QQ_APP_SECRET"],
      [/Paste the QQ AppSecret/, "qq-wizard-secret"],
    ]);
    expect(await setup(io(s.p), { section: "platform" })).toBe(0);
    const cfgText = readFileSync(configFile, "utf8");
    expect(cfgText).not.toMatch(/^owner_id/m);
    const cfg = parseConfig(cfgText, { ...baseEnv(), QQ_APP_SECRET: "qq-wizard-secret" }, configFile);
    expect(cfg.platforms.qq).toMatchObject({ enabled: true, appId: "app-1" });
    expect(cfg.platforms.qq).not.toHaveProperty("ownerId");
  });

  test("QQ setup persists AppID, openids and AppSecret without putting the secret in TOML", async () => {
    writeConfig(ACME);
    const s = prompts([
      [/Which messaging platforms/, multi(["qq"])],
      [/QQ bot AppID/, "app/openid+"],
      [/Your QQ C2C user_openid/, "owner/openid+"],
      [/Your QQ group member_openids/, "member-one, member/two"],
      [/QQ group openids rho answers/, "group-one, group/two"],
      [/Home channel for rho notices/, "group/two"],
      [/Environment variable holding the QQ AppSecret/, "CUSTOM_QQ_SECRET"],
      [/Paste the QQ AppSecret/, "qq-wizard-secret"],
    ]);
    expect(await setup(io(s.p), { section: "platform" })).toBe(0);
    expect(s.asked.some((a) => a.kind === "secret" && /QQ AppSecret/.test(a.message))).toBe(true);

    const envText = readFileSync(join(dir, ".env"), "utf8");
    expect(envText).toContain("CUSTOM_QQ_SECRET=qq-wizard-secret");
    const cfgText = readFileSync(configFile, "utf8");
    expect(cfgText).not.toContain("qq-wizard-secret");
    expect(cfgText).not.toContain("app_secret =");
    const cfg = parseConfig(cfgText, { ...baseEnv(), CUSTOM_QQ_SECRET: "qq-wizard-secret" }, configFile);
    expect(cfg.platforms.qq).toEqual({
      enabled: true,
      appId: "app/openid+",
      appSecretEnv: "CUSTOM_QQ_SECRET",
      appSecret: "qq-wizard-secret",
      ownerId: "owner/openid+",
      groupOwnerIds: ["member-one", "member/two"],
      groups: ["group-one", "group/two"],
      homeChannel: "group/two",
    });

    const again = prompts([[/Which messaging platforms/, multi(["qq"])]]);
    expect(await setup({ ...io(again.p), env: { ...baseEnv(), CUSTOM_QQ_SECRET: "qq-wizard-secret" } }, { section: "platform" })).toBe(0);
    expect(readFileSync(configFile, "utf8")).toBe(cfgText);
    expect(readFileSync(join(dir, ".env"), "utf8")).toBe(envText);
  });
});
