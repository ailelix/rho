import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gateway, Outgoing } from "../../src/gateway/platform.ts";
import { TuiPlatform, TUI_PLACE } from "../../src/tui/platform.ts";
import type { CommandRegistry } from "../../src/gateway/commands.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

const runs = { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default" as const, cleanupProgress: false, busyInput: "steer" as const, autoResume: true };
const commands = { list: () => [], match: () => null } as unknown as CommandRegistry;
const gateway = { message: async () => {}, answerApproval: async () => false, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }) } satisfies Gateway;
const out = {} as Outgoing;

describe("TuiPlatform", () => {
  test("the place is tui:tui", () => {
    expect(TUI_PLACE).toEqual({ platform: "tui", key: "tui", title: "tui" });
  });

  test("start listens, connected() follows the client, stop removes the socket", async () => {
    dir = mkdtempSync(join(tmpdir(), "rho-tuip-"));
    const sock = join(dir, "rho.sock");
    const p = new TuiPlatform({ path: sock, runs, commands, workspace: dir, log: quiet });
    await p.start(gateway);
    expect(p.connected()).toBe(false);
    await p.stop();
    expect(existsSync(sock)).toBe(false);
  });

  test("messageTools gives the agent send_file, bounded to the workspace", async () => {
    dir = mkdtempSync(join(tmpdir(), "rho-tuip-"));
    // A file planted just outside the workspace, so the test does not depend on where the temp dir is.
    const ws = join(dir, "ws");
    mkdirSync(ws);
    writeFileSync(join(dir, "outside.txt"), "not yours\n");
    const p = new TuiPlatform({ path: join(dir, "rho.sock"), runs, commands, workspace: ws, log: quiet });
    const tools = p.messageTools(TUI_PLACE, out);
    expect(tools.map((t) => t.name)).toEqual(["send_file"]);
    for (const path of ["../outside.txt", join(dir, "outside.txt")]) {
      const result = await tools[0]!.execute("1", { path }, undefined as never, undefined as never, undefined as never);
      expect([path, JSON.stringify(result)]).toEqual([path, expect.stringContaining("outside the workspace")]);
    }
  });
});

test("cron output is held while nobody is connected, and outgoing is the tui place only", async () => {
  dir = mkdtempSync(join(tmpdir(), "rho-tuip-"));
  const p = new TuiPlatform({ path: join(dir, "rho.sock"), runs, commands, workspace: dir, log: quiet });
  await p.start(gateway);
  expect(await p.post("tui:tui", "a cron said something")).toHaveLength(1);
  expect(p.outgoing("tui:tui")).toBeDefined();
  expect(p.outgoing("discord:dm-1")).toBeUndefined();
  await p.stop();
});
