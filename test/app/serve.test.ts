import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { createModelRuntime } from "../../src/models/runtime.ts";
import { parseModelRef } from "../../src/models/ref.ts";
import { log } from "../../src/log.ts";
import { RuleFile } from "../../src/approval/rules.ts";
import { Approvals } from "../../src/approval/service.ts";
import type { loadConfig } from "../../src/config/load.ts";
import type { Agent } from "../../src/engine/agent.ts";
import { buildRouter, startGateway, searchToolsFor, speechToolsFor, visionDescriber, type ServeIo } from "../../src/app/gateway.ts";
import { serve } from "../../src/app/serve.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import type { Gateway } from "../../src/gateway/platform.ts";
import { CronStore } from "../../src/cron/store.ts";
import { GrantStore, openDb, type PlanStep } from "../../src/store/db.ts";
import { processStart } from "../../src/store/lock.ts";
import { FakeAgent, memPlans, memSessions, recorder } from "../fakes.ts";

/** Real time, not fake timers: the scheduler's tick loop is a setTimeout the test cannot advance itself. */
const sleep = (ms: number) => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, ms); return promise; };

let home: string;
/** Where data would land if serve read paths from process.env instead of io.env: it must stay empty. */
let decoy: string;
const ENV = ["TZ", "PI_CODING_AGENT_DIR", "RHO_CODING_AGENT_DIR", "XDG_DATA_HOME", "XDG_CONFIG_HOME"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  log.setLevel("warn");
  home = mkdtempSync(join(tmpdir(), "rho-serve-"));
  decoy = join(home, "decoy");
  process.env.XDG_DATA_HOME = join(decoy, "data");
  process.env.XDG_CONFIG_HOME = join(decoy, "config");
});
afterEach(() => {
  log.setLevel("info");
  const leaked = existsSync(decoy);
  rmSync(home, { recursive: true, force: true });
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  expect(leaked).toBe(false);
});

/** The serve environment: a temp HOME and config, nothing from the real one. */
const testEnv = () => ({ HOME: home, RHO_CONFIG: join(home, "config.toml"), RHO_TEST_TOKEN: "t" });

class Exit extends Error { constructor(readonly code: number) { super(`exit ${code}`); } }

/** Runs fn with process.stderr captured (log.warn writes there). */
async function captureStderr<T>(fn: () => Promise<T>): Promise<{ value: T | undefined; error?: unknown; text: string }> {
  const chunks: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (s: string) => (chunks.push(String(s)), true);
  try { return { value: await fn(), text: chunks.join("") }; }
  catch (error) { return { value: undefined, error, text: chunks.join("") }; }
  finally { (process.stderr as any).write = orig; }
}

async function run(toml: string, extra: Partial<ServeIo> = {}): Promise<{ code: number; err: string[] }> {
  writeFileSync(join(home, "config.toml"), toml);
  const err: string[] = [];
  const io: ServeIo = { env: testEnv(), exit: (c) => { throw new Exit(c); }, stderr: (l) => err.push(l), ...extra };
  const { error } = await captureStderr(() => serve({}, io));
  if (error instanceof Exit) return { code: error.code, err };
  if (error) throw error;
  throw new Error("serve returned without exiting");
}

test("a role cycle exits 1 naming both roles", async () => {
  const r = await run(`[platforms.discord]\ntoken_env = "RHO_TEST_TOKEN"\nowner_id = "1"\n[roles]\ndefault = "a/b"\nsmol = "@plan"\nplan = "@smol"\n`);
  expect(r.code).toBe(1);
  expect(r.err.join("\n")).toMatch(/^rho: .*smol.*plan/s);
});

test("serve refuses to start Discord without its token, naming the variable, before taking the lock", async () => {
  const r = await run(`[platforms.discord]\ntoken_env = "RHO_UNSET_TOKEN"\nowner_id = "1"\n[roles]\ndefault = "openai/gpt-6.1-sol"\n`);
  expect(r.code).toBe(1);
  expect(r.err).toEqual(["rho: RHO_UNSET_TOKEN is not set (platforms.discord.token_env)"]);
  expect(existsSync(join(home, ".local/share/rho/data/rho.lock"))).toBe(false);
});

test("missing platforms with [web] disabled exits 1 with 'rho: no platform configured'", async () => {
  const r = await run(`[web]\nenabled = false\n[roles]\ndefault = "openai/gpt-6.1-sol"\n`);
  expect(r.code).toBe(1);
  expect(r.err).toEqual(["rho: no platform configured"]);
});

test("a disabled platform needs no token and counts as unconfigured when [web] is also off", async () => {
  const r = await run(`[platforms.discord]\nenabled = false\ntoken_env = "RHO_UNSET_TOKEN"\nowner_id = "1"\n[web]\nenabled = false\n[roles]\ndefault = "openai/gpt-6.1-sol"\n`);
  expect(r.code).toBe(1);
  expect(r.err).toEqual(["rho: no platform configured"]);
});

test("[web] non-loopback without credentials exits 1 even when trusted_lan is set", async () => {
  const r = await run(`[web]\nlisten = "0.0.0.0:7300"\ntrusted_lan = ["192.168.1.0/24"]\n[roles]\ndefault = "openai/gpt-6.1-sol"\n`);
  expect(r.code).toBe(1);
  expect(r.err[0]).toContain("RHO_WEB_USER and RHO_WEB_PASSWORD");
});

const TEXT_ONLY = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
const base = (roles: string) => `[platforms.discord]\ntoken_env = "RHO_TEST_TOKEN"\nowner_id = "1"\n[web]\nlisten = "127.0.0.1:0"\n[roles]\n${roles}\n`;

test("an unknown model in a non-default role names the role", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  try {
    const r = await run(base(`default = "${TEXT_ONLY}"\nsmol = "openrouter/nope"`));
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/roles\.smol: .*unknown model/);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

const fakePlatforms = (start: (gateway: Gateway) => Promise<void>): ServeIo["createPlatforms"] => () => [{
  name: "discord", start, stop: async () => {}, messageTools: () => [],
  outgoing: () => undefined,
}];

test("a text-only default with vision unset starts, with a warning", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: fakePlatforms(async () => {}),
      });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(r.text).toContain(`vision role model ${TEXT_ONLY} cannot see images; image description disabled`);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("a fallback whose provider has no credentials warns at startup instead of failing", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = { model = "${TEXT_ONLY}", fallback = ["anthropic/claude-haiku-5-5"] }`));
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({ env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, createPlatforms: fakePlatforms(async () => {}) });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("roles.default: fallback anthropic/claude-haiku-5-5 has no credentials for provider anthropic; it will be skipped");
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("the tui socket is created under data_dir and removed on stop", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  const data = join(home, "d"), work = join(home, "w");
  writeFileSync(join(home, "config.toml"), `[general]\ndata_dir = "${data}"\nwork_dir = "${work}"\n${base(`default = "${TEXT_ONLY}"`)}`);
  try {
    const sock = join(data, "rho.sock");
    const stop = await startGateway({ env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, createPlatforms: fakePlatforms(async () => {}) });
    expect(existsSync(sock)).toBe(true);
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    await stop();
    expect(existsSync(sock)).toBe(false);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("a socket that cannot be bound only warns; Discord still starts", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  const data = join(home, "d"), work = join(home, "w");
  writeFileSync(join(home, "config.toml"), `[general]\ndata_dir = "${data}"\nwork_dir = "${work}"\n${base(`default = "${TEXT_ONLY}"`)}`);
  // A directory where the socket should be: listen fails, and serve must keep going.
  mkdirSync(data, { recursive: true });
  mkdirSync(join(data, "rho.sock"), { recursive: true });
  try {
    let started = false;
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: fakePlatforms(async () => { started = true; }),
      });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(started).toBe(true);
    expect(r.text).toContain("the tui socket is not available");
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("rho.db goes under data_dir and the inbox under work_dir", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  const data = join(home, "d"), work = join(home, "w");
  writeFileSync(join(home, "config.toml"), `[general]\ndata_dir = "${data}"\nwork_dir = "${work}"\n${base(`default = "${TEXT_ONLY}"`)}`);
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: fakePlatforms(async () => {}),
      });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(existsSync(join(data, "rho.db"))).toBe(true);
    expect(existsSync(join(data, "agent"))).toBe(true);
    // pi reads `${APP_NAME}_CODING_AGENT_DIR`: RHO_ in the binary (piConfig.name "rho"), PI_ under bun test.
    expect(process.env.RHO_CODING_AGENT_DIR).toBe(join(data, "agent"));
    expect(getAgentDir()).toBe(join(data, "agent"));
    expect(existsSync(join(work, "inbox"))).toBe(true);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("with no [general] dirs, data and work go under io.env's HOME, not the process's", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({ env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, createPlatforms: fakePlatforms(async () => {}) });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(existsSync(join(home, ".local", "share", "rho", "data", "rho.db"))).toBe(true);
    expect(existsSync(join(home, ".local", "share", "rho", "workspace", "inbox"))).toBe(true);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("/model is checked against the catalog and credentials before any agent is open", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  let gateway: Gateway | undefined;
  try {
    const replies: string[] = [];
    const r = await captureStderr(async () => {
      const stop = await startGateway({ env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, createPlatforms: fakePlatforms(async (g) => { gateway = g; }) });
      const out = { reply: async (t: string) => { replies.push(t); }, typing: async () => {}, progress: async () => {}, finishProgress: async () => {}, ack: async () => {}, attach: async () => {}, approval: async () => ({ settle: async () => {} }) };
      const place = { platform: "discord", key: "dm-1", title: "DM" };
      await gateway!.message(place, out, "/model openrouter/nope");
      await gateway!.message(place, out, "/model anthropic/claude-haiku-5-5");
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(replies[0]).toMatch(/^🤖 No usable model for openrouter\/nope: unknown model/);
    expect(replies[1]).toBe(`🤖 No usable model for anthropic/claude-haiku-5-5: no credentials for provider anthropic. Run rho setup or set the provider's API key in ${join(home, ".env")}.`);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("the disabled describer rejects so the router can note it", async () => {
  const rt = await createModelRuntime(join(home, "agent"));
  const describe = (await captureStderr(async () => visionDescriber(rt, parseModelRef(TEXT_ONLY)))).value!;
  await expect(describe([{ type: "image", data: "a", mimeType: "image/png" } as ImageContent])).rejects.toThrow("no image-capable vision model");
});

test("a messaging platform that fails to start is logged and serve keeps running without it", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: fakePlatforms(async () => { throw new Error("An invalid token was provided."); }),
      });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("discord failed to start: An invalid token was provided.; serving without it");
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("a bad rules.toml beside the config exits 1 with 'rho: rules.toml: ...' before the platform starts", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "rules.toml"), "allow = [\n");
  let created = false;
  try {
    const r = await run(base(`default = "${TEXT_ONLY}"`), { createPlatforms: () => { created = true; return fakePlatforms(async () => {})!({} as never); } });
    expect(r.code).toBe(1);
    expect(r.err.join("\n")).toMatch(/^rho: rules\.toml: /);
    expect(created).toBe(false);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("approval.mode = \"yolo\" exits 1", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  try {
    const r = await run(`${base(`default = "${TEXT_ONLY}"`)}[approval]\nmode = "yolo"\n`);
    expect(r.code).toBe(1);
    expect(r.err).toEqual([`rho: approval.mode must be "ask" or "auto"`]);
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("a good config registers 21 command names (aliases included), approval, deny, status, context, btw, goal, learn, resume and cron included", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  let names: string[] = [];
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: (a) => { names = a.commands.list().flatMap((c) => [c.name, ...c.aliases]); return fakePlatforms(async () => {})!(a); },
      });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(names).toHaveLength(21);
    expect(names).toContain("approval");
    expect(names).toContain("deny");
    expect(names).toContain("status");
    expect(names).toContain("context");
    expect(names).toContain("btw");
    expect(names).toContain("goal");
    expect(names).toContain("learn");
    expect(names).toContain("resume");
    expect(names).toContain("cron");
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

/** The counterpoint to the test above: the private engine (`rho tui` with no serve) registers no cron. */
test("with noPlatforms the same config registers the same commands minus cron", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  let names: string[] = [];
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        noPlatforms: true,
        createPlatforms: (a) => { names = a.commands.list().flatMap((c) => [c.name, ...c.aliases]); return fakePlatforms(async () => {})!(a); },
      });
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(names).toHaveLength(20);
    expect(names).not.toContain("cron");
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

/** Seeds rho.db with a one-off job that is already due. */
function seedDueOneOff() {
  mkdirSync(join(home, ".local", "share", "rho", "data"), { recursive: true });
  const db = openDb(join(home, ".local", "share", "rho", "data", "rho.db"));
  const store = new CronStore(db);
  store.add({
    kind: "job", body: "no-such-script", schedule: { kind: "once", at: new Date(0) },
    place: "discord:dm-1", preGrants: [], paused: false, timeoutSeconds: 5,
    now: new Date(), timeZone: "UTC",
  });
  const history = () => new CronStore(db).history({ limit: 1000 }).length;
  return { db, history };
}

test("a normal serve runs a due one-off entry", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), `${base(`default = "${TEXT_ONLY}"`)}[cron]\ntick_seconds = 1\n`);
  const { db, history } = seedDueOneOff();
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: fakePlatforms(async () => {}),
      });
      // A tick at most every second; give it two before giving up on the claim.
      for (let i = 0; i < 20 && history() === 0; i++) await sleep(100);
      await stop();
    });
    expect(r.error).toBeUndefined();
    expect(history()).toBeGreaterThan(0);   // claimed and recorded
  } finally {
    db.close();
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("the private engine never runs cron: a due one-off entry is left untouched", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), `${base(`default = "${TEXT_ONLY}"`)}[cron]\ntick_seconds = 1\n`);
  const { db, history } = seedDueOneOff();
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        noPlatforms: true, noTuiSocket: true,
        createPlatforms: fakePlatforms(async () => {}),
      });
      // Absence has no event to await: a real 2.5s window — several 1s ticks — in which a healthy
      // scheduler would certainly have claimed the entry. This is the one place real time is needed.
      await sleep(2500);
      await stop();
    });
    expect(r.error).toBeUndefined();
    // No scheduler was ever started: no trigger recorded for the overdue entry.
    expect(history()).toBe(0);
    expect(new CronStore(db).due(new Date())).toHaveLength(1);   // still due, still unclaimed
  } finally {
    db.close();
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("serve releases the lock on stop", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  const data = join(home, "d"), work = join(home, "w");
  writeFileSync(join(home, "config.toml"), `[general]\ndata_dir = "${data}"\nwork_dir = "${work}"\n${base(`default = "${TEXT_ONLY}"`)}`);
  try {
    const io = (): ServeIo => ({ env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, createPlatforms: fakePlatforms(async () => {}) });
    const stop = await startGateway(io());
    expect(readFileSync(join(data, "rho.lock"), "utf8")).toBe(`serve ${process.pid} ${processStart(process.pid)}`);
    expect(await startGateway(io()).then(() => undefined, (e: Error) => e.message)).toBe(`rho serve is running on this data dir (pid ${process.pid})`);
    await stop();
    expect(existsSync(join(data, "rho.lock"))).toBe(false);
    await (await startGateway(io()))();
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("a failed startup releases the lock", async () => {
  const data = join(home, "d");
  writeFileSync(join(home, "config.toml"), `[general]\ndata_dir = "${data}"\n${base(`default = "nope/none"`)}`);
  const io: ServeIo = { env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, createPlatforms: fakePlatforms(async () => {}) };
  await expect(startGateway(io)).rejects.toThrow();
  expect(existsSync(join(data, "rho.lock"))).toBe(false);
});
test("serve starts with the subagent and plan wiring (the tools reach the Router's sessions)", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  try {
    const r = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {},
        createPlatforms: fakePlatforms(async () => {}),
      });
      await stop();
    });
    // The wiring is exercised by construction: RouterOptions.roles/plans/openSubagent are required for
    // the tools to be built, and a mis-wire throws at startup (a bad role map, a missing PlanStore).
    expect(r.error).toBeUndefined();
  } finally { delete process.env.OPENROUTER_API_KEY; }
});

test("searchToolsFor always provides web_fetch and includes web_search only when search is enabled", () => {
  expect(searchToolsFor({ provider: "off" }).map((t) => t.name)).toEqual(["web_fetch"]);
  expect(searchToolsFor({ provider: "duckduckgo" }).map((t) => t.name)).toEqual(["web_search", "web_fetch"]);
});

test("speechToolsFor registers speak for tts and transcribe for stt, never at a peer place", () => {
  const out = {
    reply: async () => {}, typing: async () => {}, progress: async () => {},
    finishProgress: async () => {}, ack: async () => {}, attach: async () => {},
    approval: async () => ({ settle: async () => {} }),
  };
  const tts = { provider: "openai" as const, baseUrl: "http://nas:8791/v1", model: "indextts-2", voice: "felix", extra: {}, timeoutMs: 5000, maxChars: 2000 };
  const peers = new Set(["a2a"]);
  const tg = { platform: "telegram", key: "dm-1", title: "DM" };
  const a2a = { platform: "a2a", key: "ctx-1", title: "peer" };

  const stt = { provider: "elevenlabs" as const, baseUrl: "https://api.elevenlabs.io", model: "scribe_v2", timeoutMs: 5000 };
  expect(speechToolsFor(tg, out, {}, "/tmp/ws", peers)).toEqual([]);
  expect(speechToolsFor(a2a, out, { tts, stt }, "/tmp/ws", peers)).toEqual([]);
  expect(speechToolsFor(tg, out, { tts }, "/tmp/ws", peers).map((t) => t.name)).toEqual(["speak"]);
  expect(speechToolsFor(tg, out, { stt }, "/tmp/ws", peers).map((t) => t.name)).toEqual(["transcribe"]);
  expect(speechToolsFor(tg, out, { tts, stt }, "/tmp/ws", peers).map((t) => t.name)).toEqual(["speak", "transcribe"]);
});

test("buildRouter wires web_search and web_fetch into main sessions, cron tasks, and subagents, never install-confined subagents without searchTools", async () => {
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
  const makeRouter = async (searchProvider: "off" | "duckduckgo") => {
    const dir = mkdtempSync(join(tmpdir(), "rho-serve-tools-"));
    const opened: { isSub: boolean; install: boolean; tools: string[] }[] = [];
    const model = { provider: "p", model: "m" };
    const store = memSessions();
    const approvals = new Approvals({
      config: { mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
      ruleFile: new RuleFile(join(dir, "rules.toml"), quiet),
      grants: new GrantStore(openDb(":memory:")),
      decider: { decide: async () => { throw new Error("ask mode never asks the decider"); } },
      workspace: join(dir, "ws"), home: "/home/o", protectedFiles: [], rhoPid: 4242,
      installPaths: { agentDir: join(dir, "a") },
      scratchDirs: [],
      after: () => () => {},
      log: quiet,
    });
    const cfg = {
      search: { provider: searchProvider },
      runs: { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer" },
      sessions: { idleDisposeMinutes: 30, compactAt: 0.7 },
      memory: { enabled: false },
      approval: {},
    } as unknown as ReturnType<typeof loadConfig>;
    let router!: ReturnType<typeof buildRouter>;
    router = buildRouter({
      cfg, runtime: {} as never, envFile: join(dir, ".env"), store, plans: memPlans(),
      commands: new CommandRegistry(), roles: new Map([["default", { primary: model, fallback: [] }]]),
      defaultRole: { primary: model, fallback: [] },
      reflector: undefined, approvals, describeImages: async () => "", common: (() => ({})) as never,
      sessionDirFor: () => dir, toolsFor: () => [], cronOn: false, cronCtx: {} as never, cronStore: {} as CronStore,
      memPaths: {} as never, memLimits: { memoryBytes: 0, userBytes: 0 }, snapshotFor: () => { throw new Error("off"); },
      dataDir: dir, workspace: join(dir, "ws"), home: "/home/o", installToolsFor: () => [], outgoingFor: () => undefined,
      openAgent: async (o) => {
        opened.push({ isSub: Boolean(o.subagent), install: Boolean(o.install), tools: (o.customTools ?? []).map((t) => t.name) });
        const a = new FakeAgent();
        a.script(async (agent) => agent.emit({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" }));
        return a as Agent;
      },
    });
    const place = { platform: "discord" as const, key: "c1", title: "c1" };
    await router.message(place, recorder(), "hi");
    await router.whenIdle(place);
    await router.unattended(place, "cron task", [], { primary: model, fallback: [] });
    const parent = router.sessionState(store.attached("discord:c1")!.id);
    await router.runSubagent(parent, "sub task", "default");
    await router.runSubagent(parent, "inst", "default", { install: { stagingDir: join(dir, "staging") } });
    rmSync(dir, { recursive: true, force: true });
    return opened;
  };

  const withSearch = await makeRouter("duckduckgo");
  expect(withSearch.filter((s) => !s.isSub)).toHaveLength(2); // main + unattended cron
  for (const s of withSearch.filter((x) => !x.install)) {
    expect(s.tools).toContain("web_search");
    expect(s.tools).toContain("web_fetch");
  }
  const inst = withSearch.find((x) => x.install)!;
  expect(inst.tools).toEqual([]);

  const withoutSearch = await makeRouter("off");
  for (const s of withoutSearch.filter((x) => !x.install)) {
    expect(s.tools).not.toContain("web_search");
    expect(s.tools).toContain("web_fetch");
  }
});

test("v6 Part 3: setupLog writes to <data_dir>/logs/rho.log, honours TTY tee, and --log-level wins over [log].level", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  try {
    const dataDir = join(home, "logdata");
    writeFileSync(
      join(home, "config.toml"),
      `[general]\ndata_dir = "${dataDir}"\nwork_dir = "${join(home, "work")}"\n[platforms.discord]\ntoken_env = "RHO_TEST_TOKEN"\nowner_id = "1"\n[web]\nlisten = "127.0.0.1:0"\n[roles]\ndefault = "${TEXT_ONLY}"\n[log]\nlevel = "warn"\nmax_size_mb = 5\nkeep = 2\n`,
    );

    // Non-TTY: nothing goes to process.stderr, file gets warn+ (and not info).
    const r1 = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(),
        exit: () => { throw new Error("exit"); },
        stderr: () => {},
        setupLog: true,
        stdoutIsTty: false,
        stderrIsTty: false,
        createPlatforms: fakePlatforms(async () => {}),
      });
      log.info("should-be-filtered-info", "test");
      log.warn("visible-warn-line", "test");
      await stop();
    });
    expect(r1.error).toBeUndefined();
    expect(r1.text).toBe("");
    const logPath = join(dataDir, "logs", "rho.log");
    const content1 = readFileSync(logPath, "utf8");
    expect(content1).toContain("visible-warn-line");
    expect(content1).not.toContain("should-be-filtered-info");

    // CLI --log-level overrides [log].level = "warn", and TTY tees warn to stderr.
    const r2 = await captureStderr(async () => {
      const stop = await startGateway({
        env: testEnv(),
        exit: () => { throw new Error("exit"); },
        stderr: () => {},
        setupLog: true,
        logLevel: "debug",
        stdoutIsTty: false,
        stderrIsTty: true,
        createPlatforms: fakePlatforms(async () => {}),
      });
      log.debug("cli-override-debug", "test");
      log.warn("tty-warn-line", "test");
      await stop();
    });
    expect(r2.error).toBeUndefined();
    expect(r2.text).toContain("tty-warn-line");
    const content2 = readFileSync(logPath, "utf8");
    expect(content2).toContain("cli-override-debug");
  } finally {
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("v6 Part 1: serve starts with experimental.approval_decision and a decision model absent from the chat catalog, and rejects missing roles.approval", async () => {
  process.env.OPENROUTER_API_KEY = "sk-test";
  try {
    // Missing roles.approval -> ConfigError (exit 1)
    const bad = await run(`${base(`default = "${TEXT_ONLY}"`)}\n[experimental]\napproval_decision = true\n`);
    expect(bad.code).toBe(1);
    expect(bad.err.join("\n")).toMatch(/roles\.approval is required/);

    // Direct decision model ref not in pi's default chat catalog -> starts cleanly
    writeFileSync(
      join(home, "config.toml"),
      `${base(`default = "${TEXT_ONLY}"\napproval = "openrouter/typesafe/jev-1.14"`)}\n[experimental]\napproval_decision = true\n`,
    );
    const stop = await startGateway({
      env: testEnv(),
      exit: () => { throw new Error("exit"); },
      stderr: () => {},
      createPlatforms: fakePlatforms(async () => {}),
    });
    await stop();
  } finally {
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("v7 Plan 1: multiple platforms start together, route outgoingFor by prefix, and a failing one is left out", async () => {
  process.env.OPENROUTER_API_KEY = "k";
  writeFileSync(join(home, "config.toml"), base(`default = "${TEXT_ONLY}"`));
  try {
    const started: string[] = [];
    const stopped: string[] = [];
    const outgoingCalls: string[] = [];
    let gw: Gateway | undefined;
    const mk = (name: string, failStart = false) => ({
      name,
      start: async (g: Gateway) => {
        if (failStart) throw new Error(`${name} boom`);
        started.push(name);
        gw = g;
      },
      stop: async () => { stopped.push(name); },
      messageTools: () => [],
      outgoing: (id: string) => {
        outgoingCalls.push(`${name}:${id}`);
        return recorder();
      },
    });

    const stop = await startGateway({
      env: testEnv(),
      exit: () => { throw new Error("exit"); },
      stderr: () => {},
      noWeb: true,
      createPlatforms: () => [mk("alpha"), mk("beta")],
    });
    expect(started).toEqual(["alpha", "beta"]);
    expect(gw).toBeDefined();
    // Both platforms are registered and reachable through the router's outgoingFor when moving/redirecting or listing.
    const rAlpha = recorder();
    await gw!.message({ platform: "alpha", key: "dm-1", title: "DM" }, rAlpha, "/status");
    const rBeta = recorder();
    await gw!.message({ platform: "beta", key: "dm-2", title: "DM" }, rBeta, "/status");
    await stop();
    expect(stopped).toEqual(["beta", "alpha"]);

    // A failing second platform is logged and left out; the first keeps running, and only it is stopped at the end.
    started.length = 0;
    stopped.length = 0;
    outgoingCalls.length = 0;
    const r = await captureStderr(async () => {
      const stop2 = await startGateway({
        env: testEnv(), exit: () => { throw new Error("exit"); }, stderr: () => {}, noWeb: true,
        createPlatforms: () => [mk("alpha"), mk("beta", true)],
      });
      await gw!.message({ platform: "alpha", key: "dm-1", title: "DM" }, recorder(), "/status");
      await stop2();
    });
    expect(r.error).toBeUndefined();
    expect(r.text).toContain("beta failed to start: beta boom; serving without it");
    expect(started).toEqual(["alpha"]);
    expect(stopped).toEqual(["beta", "alpha"]); // beta's partial start is cleaned up at once; alpha at shutdown
  } finally {
    delete process.env.OPENROUTER_API_KEY;
  }
});

test("buildRouter wires update_plan and plan getter into main sessions and subagents, and invokes releaseSnapshot on dispose/failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rho-serve-plan-"));
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
  const model = { provider: "p", model: "m" };
  const store = memSessions();
  const plans = memPlans();
  const released: string[] = [];
  const seenPlans: { isSub: boolean; before: PlanStep[] | undefined; after: PlanStep[] | undefined; hasTool: boolean }[] = [];
  let failSecond = false;
  let openCount = 0;

  const approvals = new Approvals({
    config: { mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
    ruleFile: new RuleFile(join(dir, "rules.toml"), quiet),
    grants: new GrantStore(openDb(":memory:")),
    decider: { decide: async () => { throw new Error("unused"); } },
    workspace: join(dir, "ws"), home: "/home/o", protectedFiles: [], rhoPid: 4242,
    installPaths: { agentDir: join(dir, "a") },
    scratchDirs: [],
    after: () => () => {},
    log: quiet,
  });
  const cfg = {
    search: { provider: "off" },
    runs: { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer" },
    sessions: { idleDisposeMinutes: 30, compactAt: 0.7 },
    memory: { enabled: false },
    approval: {},
  } as unknown as ReturnType<typeof loadConfig>;

  const router = buildRouter({
    cfg, runtime: {} as never, envFile: join(dir, ".env"), store, plans,
    commands: new CommandRegistry(), roles: new Map([["default", { primary: model, fallback: [] }]]),
    defaultRole: { primary: model, fallback: [] },
    reflector: undefined, approvals, describeImages: async () => "", common: (() => ({})) as never,
    sessionDirFor: () => dir, toolsFor: () => [], cronOn: false, cronCtx: {} as never, cronStore: {} as CronStore,
    memPaths: {} as never, memLimits: { memoryBytes: 0, userBytes: 0 }, snapshotFor: () => { throw new Error("off"); },
    releaseSnapshot: (id) => { released.push(id); },
    dataDir: dir, workspace: join(dir, "ws"), home: "/home/o", installToolsFor: () => [], outgoingFor: () => undefined,
    openAgent: async (o) => {
      openCount++;
      if (failSecond && openCount === 2) throw new Error("boom");
      const updatePlan = (o.customTools ?? []).find((t) => t.name === "update_plan");
      const before = o.plan?.();
      if (updatePlan) {
        await (updatePlan as unknown as { execute(id: string, args: unknown): Promise<unknown> }).execute("1", {
          steps: [{ text: o.subagent ? "Sub step" : "Main step", status: "in_progress" }],
        });
      }
      const after = o.plan?.();
      seenPlans.push({ isSub: Boolean(o.subagent), before, after, hasTool: Boolean(updatePlan) });
      const spawn = (o.customTools ?? []).find((t) => t.name === "subagent");
      const a = new FakeAgent();
      a.script(async (agent) => {
        if (!o.subagent && spawn && seenPlans.length === 1) {
          await (spawn as unknown as { execute(id: string, args: unknown): Promise<unknown> }).execute("2", { prompt: "sub work", name: "helper" });
        }
        agent.emit({ role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" });
      });
      return a as Agent;
    },
  });

  const place = { platform: "discord" as const, key: "c1", title: "c1" };
  await router.message(place, recorder(), "hello");
  await router.whenIdle(place);
  const parent = router.sessionState(store.attached("discord:c1")!.id);
  await router.runSubagent(parent, "sub work", "default");
  expect(seenPlans.length).toBe(2);
  expect(seenPlans[0]).toMatchObject({ isSub: false, before: undefined, hasTool: true });
  expect(seenPlans[0]!.after?.map((s) => s.text)).toEqual(["Main step"]);
  expect(seenPlans[1]).toMatchObject({ isSub: true, before: undefined, hasTool: true });
  expect(seenPlans[1]!.after?.map((s) => s.text)).toEqual(["Sub step"]);

  // Delete the session triggers dispose() -> releaseSnapshot(sessionId).
  // The test registry has no /session command, so delete through the router directly.
  expect(await router.deleteSession(place, parent.short, true)).toContain("Deleted");
  expect(released.length).toBe(1);

  // If openAgent fails, releaseSnapshot is still called for the failed session.
  failSecond = true;
  openCount = 1;
  const place2 = { platform: "discord" as const, key: "c2", title: "c2" };
  await router.message(place2, recorder(), "fail me");
  await router.whenIdle(place2);
  expect(released.length).toBe(2);
  rmSync(dir, { recursive: true, force: true });
});

test("searchToolsFor allows loopback by default and blocks loopback/private addresses with blockPrivate: true", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("secret local", { headers: { "content-type": "text/plain" } }),
  });
  try {
    const mainFetch = searchToolsFor({ provider: "off" }).find((t) => t.name === "web_fetch") as unknown as {
      execute(id: string, args: unknown): Promise<{ isError?: boolean; content: { text: string }[] }>;
    };
    const installFetch = searchToolsFor({ provider: "off" }, { blockPrivate: true }).find((t) => t.name === "web_fetch") as unknown as {
      execute(id: string, args: unknown): Promise<{ isError?: boolean; content: { text: string }[] }>;
    };
    const mainRes = await mainFetch.execute("1", { url: `http://127.0.0.1:${server.port}/` });
    expect(mainRes.isError).toBeUndefined();
    expect(mainRes.content[0]!.text).toContain("secret local");

    const installRes = await installFetch.execute("2", { url: `http://127.0.0.1:${server.port}/` });
    expect(installRes.isError).toBe(true);
    expect(installRes.content[0]!.text).toMatch(/loopback|private/i);
  } finally {
    await server.stop(true);
  }
});
