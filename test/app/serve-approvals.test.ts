import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RuleFile } from "../../src/approval/rules.ts";
import { Approvals } from "../../src/approval/service.ts";
import type { loadConfig } from "../../src/config/load.ts";
import type { Agent } from "../../src/engine/agent.ts";
import { approvalCommands, CommandRegistry, helpCommand, coreCommands } from "../../src/gateway/commands.ts";
import type { Place } from "../../src/gateway/platform.ts";
import { sessionCommands } from "../../src/gateway/session-commands.ts";
import { CronStore } from "../../src/cron/store.ts";
import { ensureFiles, memoryPaths } from "../../src/memory/files.ts";
import { buildRouter } from "../../src/app/gateway.ts";
import { GrantStore, openDb } from "../../src/store/db.ts";
import { FakeAgent, memPlans, memSessions, recorder } from "../fakes.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const model = { provider: "p", model: "a" };

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(cond()).toBe(true);
}

/**
 * serve's own Router wiring (buildRouter) with a real Approvals in ask mode. Only the model's agent is fake:
 * its run makes one `bash` call through the approval hook serve gives openAgent, and runs the tool if allowed.
 */
function served() {
  const dir = mkdtempSync(join(tmpdir(), "rho-serve-approvals-"));
  const approvals = new Approvals({
    config: { mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
    ruleFile: new RuleFile(join(dir, "rules.toml"), quiet),
    grants: new GrantStore(openDb(":memory:")),
    decider: { decide: async () => { throw new Error("ask mode never asks the decider"); } },
    workspace: join(dir, "ws"), home: "/home/o", protectedFiles: [], rhoPid: 4242,
    installPaths: { agentDir: "/home/o/agent" },
    scratchDirs: [],
    after: () => () => {},
    log: quiet,
  });
  const commands = new CommandRegistry();
  for (const c of coreCommands()) commands.register(c);
  for (const c of sessionCommands()) commands.register(c);
  for (const c of approvalCommands()) commands.register(c);
  commands.register(helpCommand(commands));
  const ran: string[] = [];
  const reasons: string[] = [];
  const cfg = {
    runs: { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer" },
    sessions: { idleDisposeMinutes: 30, compactAt: 0.7 },
    memory: { enabled: false },
    approval: {},
  } as unknown as ReturnType<typeof loadConfig>;
  const router = buildRouter({
    cfg, runtime: {} as never, envFile: join(dir, ".env"), store: memSessions(), plans: memPlans(), commands,
    roles: new Map(), defaultRole: { primary: model, fallback: [] }, reflector: undefined, approvals,
    describeImages: async () => "", common: (() => ({})) as never, sessionDirFor: () => dir,
    toolsFor: () => [], cronOn: false, cronCtx: {} as never, cronStore: {} as CronStore,
    memPaths: {} as never, memLimits: { memoryBytes: 0, userBytes: 0 }, snapshotFor: () => { throw new Error("memory is off"); },
    dataDir: dir, workspace: join(dir, "ws"), home: "/home/o", installToolsFor: () => [],
    outgoingFor: () => undefined,
    openAgent: async (o) => {
      const agent = new FakeAgent();
      agent.script(async (a) => {
        const r = await o.approval.check({ tool: "bash", input: { command: "rm -rf build" } }, { sessionFile: "/s/a.jsonl" });
        if (r.allow) ran.push("rm -rf build"); else reasons.push(r.why);
        a.emit({ role: "assistant", content: [{ type: "text", text: r.allow ? "ran it" : "not run" }], stopReason: "stop" });
      });
      return agent as Agent;
    },
  });
  return { router, ran, reasons };
}

describe("serve's router and Approvals", () => {
  test("serve's router asks a real Approvals and a button answers it", async () => {
    const { router, ran, reasons } = served();
    const out = recorder();
    await router.message(place, out, "clean up");
    await waitFor(() => out.approvals.length === 1);
    expect(out.approvals[0]!.tool).toBe("bash");
    expect(await router.answerApproval(out.approvals[0]!.id, "once")).toBe(true);
    await router.whenIdle(place);
    expect(ran).toEqual(["rm -rf build"]);
    expect(reasons).toEqual([]);
    expect(out.replies).toEqual(["ran it"]);
  });

  test("/deny answers the attached session's prompt", async () => {
    const { router, ran, reasons } = served();
    const out = recorder();
    await router.message(place, out, "clean up");
    await waitFor(() => out.approvals.length === 1);
    await router.message(place, recorder(), "/deny");
    await router.whenIdle(place);
    expect(ran).toEqual([]);
    expect(reasons).toEqual(["the user denied it"]);
    expect(out.settled).toEqual(["🚫 Denied."]);
  });

  test("v4 Plan 1: editing MEMORY.md in ask mode reaches neither owner nor decider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-serve-mem-"));
    const agentDir = join(dir, "agent");
    const memPaths = memoryPaths(agentDir);
    ensureFiles(memPaths);
    let deciderCalls = 0;
    const approvals = new Approvals({
      config: { mode: "ask", policy: "", timeoutSeconds: 300, cronTimeoutSeconds: 43200, allow: [], ask: [], deny: [] },
      ruleFile: new RuleFile(join(dir, "rules.toml"), quiet),
      grants: new GrantStore(openDb(":memory:")),
      decider: { decide: async () => { deciderCalls++; throw new Error("never"); } },
      workspace: join(dir, "ws"), home: "/home/o", protectedFiles: [], rhoPid: 4242,
      installPaths: { agentDir },
      scratchDirs: [],
      agentExempt: Object.values(memPaths),
      after: () => () => {},
      log: quiet,
    });
    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);
    for (const c of sessionCommands()) commands.register(c);
    for (const c of approvalCommands()) commands.register(c);
    commands.register(helpCommand(commands));
    let allowed = false;
    const cfg = {
      runs: { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default", cleanupProgress: false, busyInput: "steer" },
      sessions: { idleDisposeMinutes: 30, compactAt: 0.7 },
      memory: { enabled: true, memoryBytes: 8192, userBytes: 4096, nudgeEveryTurns: 20, nudgeEveryMinutes: 0, idleRefreshMinutes: 5 },
      approval: {},
    } as unknown as ReturnType<typeof loadConfig>;
    const router = buildRouter({
      cfg, runtime: {} as never, envFile: join(dir, ".env"), store: memSessions(), plans: memPlans(), commands,
      roles: new Map(), defaultRole: { primary: model, fallback: [] }, reflector: undefined, approvals,
      describeImages: async () => "", common: (() => ({})) as never, sessionDirFor: () => dir,
      toolsFor: () => [], cronOn: false, cronCtx: {} as never, cronStore: {} as CronStore,
      memPaths, memLimits: { memoryBytes: 8192, userBytes: 4096 },
      snapshotFor: () => ({ current: () => ({ memory: "", user: "" }), section: () => "", refresh: () => {}, lastTaken: () => undefined }),
      dataDir: dir, workspace: join(dir, "ws"), home: "/home/o", installToolsFor: () => [],
      outgoingFor: () => undefined,
      openAgent: async (o) => {
        const agent = new FakeAgent();
        agent.script(async (a) => {
          const r = await o.approval.check({ tool: "edit", input: { path: memPaths.memory, oldText: "", newText: "fact (2026-11-27)\n" } }, { sessionFile: "/s/a.jsonl" });
          allowed = r.allow;
          a.emit({ role: "assistant", content: [{ type: "text", text: "noted" }], stopReason: "stop" });
        });
        return agent as Agent;
      },
    });
    const out = recorder();
    await router.message(place, out, "remember that");
    await router.whenIdle(place);
    expect(allowed).toBe(true);
    expect(out.approvals).toEqual([]);
    expect(deciderCalls).toBe(0);
    expect(out.replies).toEqual(["noted"]);
  });
});
