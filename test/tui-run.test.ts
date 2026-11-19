import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gateway, Outgoing, Place } from "../src/gateway/platform.ts";
import { TUI_PLACE } from "../src/tui/platform.ts";
import type { ServerFrame } from "../src/tui/protocol.ts";
import { runTui, type TuiView } from "../src/tui/run.ts";
import type { ServeIo } from "../src/serve.ts";

const runs = { maxTurns: 0, maxMinutes: 0, progressEvery: 0, cleanupProgress: false, busyInput: "steer" as const };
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
      commandNames: ["help", "new"],
      // The private engine, stood up with a fake platform so no model or socket is needed.
      startGateway: async (io: ServeIo): Promise<() => Promise<void>> => {
        const platform = io.createPlatform!({
          discord: undefined, runs, commands: { list: () => [], match: () => null } as never,
          inbox: join(dir, "work", "inbox"), isNewPlace: () => true,
        });
        expect(platform.name).toBe("tui");
        const gateway: Gateway = {
          message: async (_p: Place, _o: Outgoing, text: string) => { received.push(text); },
          answerApproval: async () => true,
        };
        await platform.start(gateway);
        expect(platform.messageTools(TUI_PLACE, {} as Outgoing).map((t) => t.name)).toEqual(["send_file"]);
        return async () => { stopped++; };
      },
      render: async (view: TuiView, frames: ServerFrame[]) => {
        rendered = view;
        expect(frames).toEqual([]);
        expect(view.commandNames).toEqual(["help", "new"]);
        expect(lines[0]).toContain("no serve running");
        expect(lines[0]).toContain("starting a private engine");
        view.send("hello from the terminal");
        await new Promise((r) => setTimeout(r, 5));
      },
    });

    expect(stopped).toBe(1);
    expect(rendered).toBeDefined();
    expect(received).toEqual(["hello from the terminal"]);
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
  const { log } = await import("../src/log.ts");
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
