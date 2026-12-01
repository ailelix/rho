import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry, coreCommands } from "../../src/gateway/commands.ts";
import { sessionCommands } from "../../src/gateway/session-commands.ts";
import type { Outgoing, Place } from "../../src/gateway/platform.ts";
import { Router } from "../../src/gateway/router.ts";
import { runInstall } from "../../src/install/tools.ts";
import { FakeAgent, memPlans, memSessions, recorder } from "../fakes.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-pneutral-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("platform-neutral gateway behaviour", () => {
  test("/session load appends recap on any platform without history/showsHistory, and skips it when history or showsHistory is present", async () => {
    const store = memSessions();
    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);
    for (const c of sessionCommands()) commands.register(c);
    const outMap = new Map<string, Outgoing>();
    const agent = new FakeAgent();
    agent.script(async (a) => {
      a.emit({ role: "assistant", content: [{ type: "text", text: "Answer 1" }], stopReason: "stop" });
    });

    const router = new Router({
      store,
      plans: memPlans(),
      commands,
      defaultRole: { primary: { provider: "p", model: "m" }, fallback: [] },
      roles: new Map([["default", { primary: { provider: "p", model: "m" }, fallback: [] }]]),
      runs: { maxTurns: 10, maxMinutes: 1, progressEvery: 0, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      sessions: { idleDisposeMinutes: 30, compactAtTokens: 0 },
      open: async () => agent as never,
      describeImages: async () => "",
      agentSeesImages: () => true,
      contextWindow: () => null,
      outgoingFor: (id) => outMap.get(id),
    });

    const p1: Place = { platform: "discord", key: "dm-1", title: "DM" };
    const out1 = recorder();
    outMap.set("discord:dm-1", out1);
    await router.message(p1, out1, "Hello rho");
    await router.whenIdle(p1);
    const sid = store.attached("discord:dm-1")!.id;
    // Inject a minimal session file with one exchange so sessionHistory finds it.
    const sessFile = join(dir, "s1.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-12-01T00:00:00.000Z", cwd: dir }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-12-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "Hello rho" }] } }),
      JSON.stringify({ type: "message", id: "m2", parentId: "m1", timestamp: "2026-12-01T00:00:01.000Z", message: { role: "assistant", content: [{ type: "text", text: "Answer 1" }], stopReason: "stop" } }),
    ];
    await Bun.write(sessFile, lines.join("\n") + "\n");
    agent.sessionFile = sessFile;
    store.setFile(sid, sessFile);

    // 1. Telegram (no history, no showsHistory) gets the recap.
    const pTg: Place = { platform: "telegram", key: "dm-2", title: "DM" };
    const outTg = recorder();
    outMap.set("telegram:dm-2", outTg);
    await router.message(pTg, outTg, `/session load ${sid.slice(0, 4)}`);
    expect(outTg.replies.at(-1)).toContain("Hello rho");
    expect(outTg.replies.at(-1)).toContain("Answer 1");

    // 2. Web (showsHistory: true) does NOT get the recap.
    const pWeb: Place = { platform: "web", key: "web", title: "web" };
    const outWeb = { ...recorder(), showsHistory: true };
    outMap.set("web:web", outWeb);
    await router.message(pWeb, outWeb, `/session load ${sid.slice(0, 4)}`);
    expect(outWeb.replies.at(-1)).not.toContain("Hello rho");

    // 3. TUI (implements history) does NOT get the recap.
    const pTui: Place = { platform: "tui", key: "tui", title: "tui" };
    const histReceived: unknown[] = [];
    const outTui = { ...recorder(), history: (e: unknown[]) => histReceived.push(...e) };
    outMap.set("tui:tui", outTui);
    await router.message(pTui, outTui, `/session load ${sid.slice(0, 4)}`);
    expect(outTui.replies.at(-1)).not.toContain("Hello rho");
    expect(histReceived.length).toBeGreaterThan(0);
  });

  test("runInstall without ctx.secret returns a helpful WebUI/tui secret message", async () => {
    const res = await runInstall("fake-mcp", {
      agentDir: join(dir, "agent"),
      dataDir: join(dir, "data"),
      configDir: join(dir, "cfg"),
      searchTools: [],
      runInstallSubagent: async () => JSON.stringify({
        outcome: "ok",
        summary: "ok",
        mcpServers: [{ name: "srv", url: "https://example.com/mcp", headers: { Authorization: "Bearer ${MY_SECRET_KEY}" }, secrets: ["MY_SECRET_KEY"] }],
      }),
      ask: async () => true,
      // secret intentionally omitted (like Telegram, Slack, Matrix)
    });
    expect(res.installed).toBeUndefined();
    expect(res.isError).toBe(true);
    expect(res.text).toContain(
      "🔑 MY_SECRET_KEY is needed, and this platform cannot take secrets. Run the install from the WebUI settings (MCP) or from rho tui, where it can be entered.",
    );
  });
});
