import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gateway, Outgoing, Place } from "../../src/gateway/platform.ts";
import { TUI_PLACE } from "../../src/tui/platform.ts";
import { PROTOCOL_VERSION, type ServerFrame, type TuiView } from "../../src/tui/protocol.ts";
import { runTui } from "../../src/app/tui.ts";
import type { ServeIo } from "../../src/app/gateway.ts";

const runs = { maxTurns: 0, maxMinutes: 0, progressEvery: 0, progress: "default" as const, cleanupProgress: false, busyInput: "steer" as const, autoResume: true };
let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

function config() {
  dir = mkdtempSync(join(tmpdir(), "rho-tui-run-"));
  const path = join(dir, "config.toml");
  writeFileSync(path, ["[general]", `data_dir = "${join(dir, "data")}"`, `work_dir = "${join(dir, "work")}"`, "[roles]", 'default = "openrouter/x"', ""].join("\n"));
  return { env: { HOME: dir, RHO_CONFIG: path, OPENROUTER_API_KEY: "k" }, path };
}

describe("rho tui", () => {
  test("with no serve running it starts a private engine, renders, sends, and stops it", async () => {
    const { env } = config();
    const lines: string[] = [];
    const received: string[] = [];
    let stopped = 0;
    let rendered: TuiView | undefined;

    await runTui({
      env,
      stderr: (l) => lines.push(l),
      // The private engine, stood up with a fake platform so no model or socket is needed.
      startGateway: async (io: ServeIo): Promise<() => Promise<void>> => {
        // The private engine must shut cron off: no scheduler, no /cron, no cron tools.
        expect(io.noPlatforms).toBe(true);
        expect(io.noTuiSocket).toBe(true);
        const [platform] = io.createPlatforms!({
          platforms: {}, runs, commands: { list: () => [], match: () => null } as never,
          inbox: join(dir, "work", "inbox"), isNewPlace: () => true,
        });
        expect(platform!.name).toBe("tui");
        const gateway: Gateway = {
          message: async (_p: Place, _o: Outgoing, text: string) => { received.push(text); },
          answerApproval: async () => true, complete: (t: string) => [{ value: `${t}b`, label: "ab" }],
          commandList: () => ["help", "new", "skill", "mcp"].map((name) => ({ name, description: name, usage: "" })),
          status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
        };
        await platform!.start(gateway);
        expect(platform!.messageTools(TUI_PLACE, {} as Outgoing).map((t) => t.name)).toEqual(["send_file"]);
        return async () => { stopped++; };
      },
      render: async (view: TuiView, frames: ServerFrame[]) => {
        rendered = view;
        expect(frames).toEqual([{ t: "status", view: { model: "p/a", contextTokens: null, contextWindow: null } }]);
        // The dropdown is the gateway's own list: /skill and /mcp are in it, and nothing is filtered out.
        expect(view.commands.map((c) => c.name)).toEqual(["help", "new", "skill", "mcp"]);
        expect(lines[0]).toContain("no serve running");
        expect(lines[0]).toContain("starting a private engine");
        expect(await view.complete("/stop a")).toEqual([{ value: "/stop ab", label: "ab" }]);
        view.send("hello from the terminal");
        await new Promise((r) => setTimeout(r, 5));
      },
    });

    expect(stopped).toBe(1);
    expect(rendered).toBeDefined();
    expect(received).toEqual(["hello from the terminal"]);
  });

  test("the private engine shows the current status at start", async () => {
    const { env } = config();
    const known = { session: { short: "a3f9", title: "Tidy" }, model: "p/a", contextTokens: 5, contextWindow: 100 };
    const hist = [{ kind: "you" as const, text: "earlier" }, { kind: "rho" as const, text: "reply" }];
    let initialFrames: ServerFrame[] = [];
    await runTui({
      env, stderr() {},
      startGateway: async (io: ServeIo): Promise<() => Promise<void>> => {
        const [platform] = io.createPlatforms!({
          platforms: {}, runs, commands: { list: () => [], match: () => null } as never,
          inbox: join(dir, "work", "inbox"), isNewPlace: () => true,
        });
        await platform!.start({
          message: async () => {}, answerApproval: async () => true, complete: () => [], commandList: () => [],
          status: (key: string) => (key === "tui:tui" ? known : { model: "other", contextTokens: null, contextWindow: null }),
          history: (key: string) => (key === "tui:tui" ? hist : undefined),
        });
        return async () => {};
      },
      render: async (_v: TuiView, frames: ServerFrame[]) => { initialFrames = [...frames]; },
    });
    expect(initialFrames).toEqual([
      { t: "status", view: known },
      { t: "history", entries: hist },
    ]);
  });

  test("the private engine settles a prompt whose answer returns false", async () => {
    const { env } = config();
    const settled = Promise.withResolvers<ServerFrame>();
    await runTui({
      env, stderr() {},
      startGateway: async (io: ServeIo): Promise<() => Promise<void>> => {
        const [platform] = io.createPlatforms!({
          platforms: {}, runs, commands: { list: () => [], match: () => null } as never,
          inbox: join(dir, "work", "inbox"), isNewPlace: () => true,
        });
        await platform!.start({
          // false is what a settled prompt answers: it timed out, or was answered elsewhere.
          message: async () => {}, answerApproval: async () => false, complete: () => [], commandList: () => [],
          status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
        });
        return async () => {};
      },
      render: async (view: TuiView) => {
        view.subscribe((f) => settled.resolve(f));
        view.answer("p1", "once");
        expect(await settled.promise).toEqual({ t: "settle", id: "p1", outcome: "This approval is no longer pending." });
      },
    });
  });
  test("a [platforms.discord] section without its token does not stop the private engine", async () => {
    const { env, path } = config();
    writeFileSync(path, `[platforms.discord]\ntoken_env = "RHO_UNSET_TOKEN"\nowner_id = "1"\n`, { flag: "a" });
    let started = 0;
    await runTui({
      env,
      stderr() {},
      startGateway: async (io: ServeIo): Promise<() => Promise<void>> => {
        const [platform] = io.createPlatforms!({
          platforms: {}, runs, commands: { list: () => [], match: () => null } as never,
          inbox: join(dir, "work", "inbox"), isNewPlace: () => true,
        });
        await platform!.start({
          message: async () => {}, answerApproval: async () => true, complete: () => [],
          commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
        } as unknown as Gateway);
        started++;
        return async () => {};
      },
      render: async () => {},
    });
    expect(started).toBe(1);
  });
  test("an unreadable config fails before anything starts", async () => {
    await expect(runTui({
      env: { HOME: "/nonexistent", RHO_CONFIG: "/nonexistent/config.toml" },
      stderr() {},
      render: async () => {},
    })).rejects.toThrow("does not exist");
  });
});

test("the log sink is cleared when rho tui ends, even by a failure", async () => {
  const { env } = config();
  const { log } = await import("../../src/log.ts");
  const orig = log.setSink;
  const sinks: unknown[] = [];
  log.setSink = (fn) => { sinks.push(fn); orig(fn); };
  await expect(runTui({
    env,
    stderr() {},
    render: async () => {},
    startGateway: async () => { throw new Error("boom after bind"); },
  })).rejects.toThrow("boom");
  // The run sets a sink and, when it ends by any path, clears it again.
  expect(sinks.length).toBe(2);
  expect(sinks[0]).toBeTypeOf("function");
  expect(sinks[1]).toBeUndefined();
});

test("a refused handshake for 'another client' does not fall back to a private engine", async () => {
  const { env } = config();
  // A server that answers the handshake with a refusal: the exact shape a busy serve gives.
  const { mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { loadConfig, findConfigFile } = await import("../../src/config/load.ts");
  const cfg = loadConfig(findConfigFile(env as Record<string, string>, process.execPath), env as Record<string, string>);
  mkdirSync(cfg.paths.dataDir, { recursive: true });
  const sock = join(cfg.paths.dataDir, "rho.sock");
  const { listenTui } = await import("../../src/tui/server.ts");
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
  const busy = await listenTui({
    path: sock, place: { platform: "tui", key: "tui", title: "tui" }, log: quiet,
    gateway: { message: async () => {}, answerApproval: async () => true, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }) },
  });
  try {
    // Hold the one client slot with a bare connection.
    const holder = await Bun.connect<undefined>({ unix: sock, socket: { data() {}, open(s) { s.write(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION }) + "\n"); } } });
    await new Promise((r) => setTimeout(r, 100));
    let privateStarted = false;
    await expect(runTui({
      env, stderr() {}, render: async () => {},
      startGateway: async () => { privateStarted = true; return async () => {}; },
    })).rejects.toThrow(/already has a terminal/);
    expect(privateStarted).toBe(false);
    holder.end();
  } finally {
    await busy.close();
  }
});

test("over the socket the dropdown's commands arrive with the hello", async () => {
  const { env } = config();
  const { mkdirSync } = await import("node:fs");
  const { loadConfig, findConfigFile } = await import("../../src/config/load.ts");
  const cfg = loadConfig(findConfigFile(env as Record<string, string>, process.execPath), env as Record<string, string>);
  mkdirSync(cfg.paths.dataDir, { recursive: true });
  const { listenTui } = await import("../../src/tui/server.ts");
  const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
  const served = await listenTui({
    path: join(cfg.paths.dataDir, "rho.sock"), place: { platform: "tui", key: "tui", title: "tui" }, log: quiet,
    gateway: {
      message: async () => {}, answerApproval: async () => true, complete: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
      commandList: () => [{ name: "skill", description: "Install a skill", usage: "" }],
    },
  });
  try {
    let seen: string[] = [];
    await runTui({ env, stderr() {}, render: async (view) => { seen = view.commands.map((c) => c.name); } });
    expect(seen).toEqual(["skill"]);
  } finally {
    await served.close();
  }
});

test("v6 Part 3: rho tui writes logs to <data_dir>/logs/rho.log and leaves old <config_dir>/rho.log untouched", async () => {
  const { env } = config();
  const { existsSync, readFileSync } = await import("node:fs");
  const { log } = await import("../../src/log.ts");
  const oldLogPath = join(dir, "rho.log");
  writeFileSync(oldLogPath, "old-untouched\n");

  await runTui({
    env,
    stderr() {},
    startGateway: async (io) => {
      const fake: Gateway = {
        message: async () => {},
        answerApproval: async () => true,
        complete: () => [],
        commandList: () => [],
        status: () => ({ model: "openrouter/x", contextTokens: null, contextWindow: null }),
      };
      await io.createPlatforms!({ platforms: {}, runs, commands: {} as never, inbox: "", isNewPlace: () => true })[0]!.start(fake);
      return async () => {};
    },
    render: async () => {
      log.info("tui-private-log-line", "tui");
    },
  });

  expect(readFileSync(oldLogPath, "utf8")).toBe("old-untouched\n");
  const newLogPath = join(dir, "data", "logs", "rho.log");
  expect(existsSync(newLogPath)).toBe(true);
  expect(readFileSync(newLogPath, "utf8")).toContain("tui-private-log-line");
});
