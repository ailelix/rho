import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "../../src/approval/call.ts";
import type { ApprovalDecider, Decision, DecisionRequest } from "../../src/approval/decider.ts";
import { RuleFile } from "../../src/approval/rules.ts";
import { Approvals, OWNER_AWAY_MESSAGE, type RunInfo } from "../../src/approval/service.ts";
import type { RhoConfig } from "../../src/config/load.ts";
import { GrantStore, openDb } from "../../src/store/db.ts";
import type { ApprovalRecordInput } from "../../src/store/approvals.ts";
import { UndoStore } from "../../src/undo/store.ts";
import { recorder } from "../fakes.ts";

const P = "discord:dm-1";
const SF = "/s/a.jsonl";
const bash = (command: string): ToolCall => ({ tool: "bash", input: { command } });
const guardedRm = bash("rm -rf /var/cache/foo");
const guardedKill = bash("kill 4242");
const criticalRm = bash("rm -rf /");

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-approval-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

class FakeDecider implements ApprovalDecider {
  reqs: DecisionRequest[] = [];
  next: Decision | Error = { verdict: "APPROVE", reason: "" };
  async decide(req: DecisionRequest): Promise<Decision> {
    this.reqs.push(req);
    if (this.next instanceof Error) throw this.next;
    return this.next;
  }
}

function setup(
  mode: "ask" | "auto" = "ask",
  extra: Partial<ConstructorParameters<typeof Approvals>[0]> = {},
  configOver: Partial<RhoConfig["approval"]> = {},
) {
  const timers: { fn: () => void; ms: number; cancelled: boolean }[] = [];
  const decider = new FakeDecider();
  const rulesPath = join(dir, "rules.toml");
  const ruleFile = new RuleFile(rulesPath);
  const grants = new GrantStore(openDb(":memory:"));
  const lines: string[] = [];
  const records: ApprovalRecordInput[] = [];
  const config: RhoConfig["approval"] = {
    mode,
    policy: "",
    timeoutSeconds: 300,
    cronTimeoutSeconds: 43200,
    allow: [],
    ask: [],
    deny: [],
    ...configOver,
  };
  let n = 0;
  const workspace = join(dir, "ws");
  const svc = new Approvals({
    config,
    ruleFile,
    grants,
    decider,
    workspace,
    home: "/home/o",
    scratchDirs: ["/tmp"],
    onRecord: (r) => records.push(r),
    ...extra,
    after: (fn, ms) => {
      const t = { fn, ms, cancelled: false };
      timers.push(t);
      return () => { t.cancelled = true; };
    },
    log: { info: (m: string, c?: string) => lines.push(`${c} ${m}`), warn() {}, error() {}, debug() {}, setLevel() {} } as never,
    newId: () => `id${++n}`,
  });
  const out = recorder();
  const begin = (o: Partial<RunInfo> = {}) => svc.beginRun(P, { out, ownerText: "clean up", attended: true, ...o });
  begin();
  return { svc, out, decider, timers, grants, rulesPath, lines, records, begin, config, workspace };
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const live = (t: { cancelled: boolean }[]) => t.filter((x) => !x.cancelled).length;

describe("ask mode and narrow alwaysRules", () => {
  test("normal guard shows four choices with narrow rule; once allows", async () => {
    const { svc, out, timers, records } = setup("ask");
    const p = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0]!.choices).toEqual(["once", "session", "always", "deny"]);
    expect(out.approvals[0]!.alwaysRules).toEqual(["Bash(rm -rf /var/cache/foo*)"]);
    expect(await svc.answer(P, "once")).toBe("answered");
    expect(await p).toEqual({ allow: true });
    expect(out.settled).toEqual(["✅ Allowed once."]);
    expect(live(timers)).toBe(0);
    expect(records).toHaveLength(1);
    expect(records[0]!.decidedBy).toBe("owner");
  });

  test("ephemeral kill PID offers only once/deny (no alwaysRules)", async () => {
    const { svc, out } = setup("ask");
    const p = svc.check(P, guardedKill, { sessionFile: SF });
    await tick();
    expect(out.approvals[0]!.choices).toEqual(["once", "deny"]);
    expect(out.approvals[0]!.alwaysRules).toEqual([]);
    expect(await svc.answer(P, "always")).toBe("not-offered");
    await svc.answer(P, "once");
    expect(await p).toEqual({ allow: true });
  });

  test("session stores narrow grant so repeat call runs immediately", async () => {
    const { svc, out, grants } = setup("ask");
    const p = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    await svc.answer(P, "session");
    expect(await p).toEqual({ allow: true });
    expect(grants.list(SF)).toEqual(["Bash(rm -rf /var/cache/foo*)"]);
    expect(await svc.check(P, guardedRm, { sessionFile: SF })).toEqual({ allow: true });
    expect(out.approvals).toHaveLength(1);
  });

  test("always persists narrow rule to rules.toml", async () => {
    const { svc, out, rulesPath } = setup("ask");
    const p = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    await svc.answer(P, "always");
    expect(await p).toEqual({ allow: true });
    expect(readFileSync(rulesPath, "utf8")).toContain("Bash(rm -rf /var/cache/foo*)");
    expect(out.settled[0]).toContain("Always allowed");
    expect(await svc.check(P, guardedRm, { sessionFile: SF })).toEqual({ allow: true });
  });

  test("default-allow calls neither prompt nor call decider nor log nor record", async () => {
    const { svc, out, decider, lines, records } = setup("auto");
    for (const call of [
      bash("ls -la"),
      bash("grep -rn foo src/"),
      bash("rm -rf /tmp/scratch"),
      { tool: "read", input: { path: "/home/o/.config/rho/config.toml" } },
      { tool: "read", input: { path: "/home/o/.local/share/rho/data/agent/auth.json" } },
      { tool: "write", input: { path: "/opt/outside/note.txt", content: "hi" } },
    ]) {
      expect(await svc.check(P, call, { sessionFile: SF })).toEqual({ allow: true });
    }
    expect(out.approvals).toHaveLength(0);
    expect(decider.reqs).toHaveLength(0);
    expect(lines).toEqual([]);
    expect(records).toEqual([]);
  });

  test("deny rule blocks immediately with decidedBy rule", async () => {
    const { svc, out, decider, records } = setup("auto", {}, { deny: ["Bash(git push*)"] });
    const res = await svc.check(P, bash("git push origin main"), { sessionFile: SF });
    expect(res.allow).toBe(false);
    expect(out.approvals).toHaveLength(0);
    expect(decider.reqs).toHaveLength(0);
    expect(records[0]!.decidedBy).toBe("rule");
  });
});

describe("bypassRole (owner ask rule) and critical guards", () => {
  test("owner ask rule bypasses Layer 3 role in auto mode and offers once/deny only", async () => {
    const { svc, out, decider } = setup("auto", {}, { ask: ["Bash(git push*)"] });
    const p = svc.check(P, bash("git push origin main"), { sessionFile: SF });
    await tick();
    expect(decider.reqs).toHaveLength(0);
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0]!.choices).toEqual(["once", "deny"]);
    expect(out.approvals[0]!.alwaysRules).toEqual([]);
    await svc.answer(P, "once");
    expect(await p).toEqual({ allow: true });
  });

  test("critical guard goes through Layer 3 role in auto mode and never offers alwaysRules on escalate", async () => {
    const { svc, out, decider } = setup("auto", {}, { allow: ["Bash(rm*)"] });
    // Even with broad allow rule, critical guard goes to Layer 3.
    decider.next = { verdict: "APPROVE", reason: "owner explicitly asked" };
    expect(await svc.check(P, criticalRm, { sessionFile: SF })).toEqual({ allow: true });
    expect(decider.reqs).toHaveLength(1);
    expect(out.approvals).toHaveLength(0);

    // On ESCALATE, owner sees once/deny only (no alwaysRules).
    decider.next = { verdict: "ESCALATE", reason: "unsure about /" };
    const p = svc.check(P, criticalRm, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0]!.choices).toEqual(["once", "deny"]);
    expect(out.approvals[0]!.alwaysRules).toEqual([]);
    expect(out.approvals[0]!.escalated).toBe("unsure about /");
    await svc.answer(P, "deny");
    expect((await p).allow).toBe(false);
  });

  test("critical guard in ask mode prompts owner directly with once/deny only", async () => {
    const { svc, out, decider } = setup("ask", {}, { allow: ["Bash"] });
    const p = svc.check(P, criticalRm, { sessionFile: SF });
    await tick();
    expect(decider.reqs).toHaveLength(0);
    expect(out.approvals[0]!.choices).toEqual(["once", "deny"]);
    expect(out.approvals[0]!.alwaysRules).toEqual([]);
    await svc.answer(P, "deny");
    expect((await p).allow).toBe(false);
  });
});

describe("auto mode, circuit breaker, owner away, and cron", () => {
  test("APPROVE runs, DENY increments circuit breaker, ESCALATE prompts owner", async () => {
    const { svc, out, decider, records } = setup("auto");
    decider.next = { verdict: "APPROVE", reason: "ok" };
    expect(await svc.check(P, guardedRm, { sessionFile: SF })).toEqual({ allow: true });
    expect(records[0]!.decidedBy).toBe("model");

    decider.next = { verdict: "DENY", reason: "not requested" };
    const d1 = await svc.check(P, guardedRm, { sessionFile: SF });
    const d2 = await svc.check(P, guardedRm, { sessionFile: SF });
    const d3 = await svc.check(P, guardedRm, { sessionFile: SF });
    expect([d1.allow, d2.allow, d3.allow]).toEqual([false, false, false]);

    // 4th call hits MAX_AUTO_DENIALS -> prompts owner in attended run
    const p = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(1);
    await svc.answer(P, "once");
    expect(await p).toEqual({ allow: true });
  });

  test("owner away skips subsequent prompts until next owner message", async () => {
    const { svc, out, timers } = setup("ask");
    const p1 = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(1);
    timers[0]!.fn();
    const r1 = await p1;
    expect(r1).toMatchObject({ allow: false, message: OWNER_AWAY_MESSAGE });
    expect(svc.skippedOf(P)).toHaveLength(1);

    // Second call skips immediately without prompting
    const r2 = await svc.check(P, guardedRm, { sessionFile: SF });
    expect(r2).toMatchObject({ allow: false, message: OWNER_AWAY_MESSAGE });
    expect(out.approvals).toHaveLength(1);

    // Next owner message clears ownerAway
    svc.noteOwnerMessage(P, "I am back");
    const p3 = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(2);
    await svc.answer(P, "once");
    expect(await p3).toEqual({ allow: true });
  });

  test("cron run waits cronTimeoutSeconds and honors preGrants for normal guards only", async () => {
    const { svc, out, timers, begin } = setup("ask");
    begin({
      attended: false,
      cron: { entry: "nightly" },
      preGrants: ["Bash(rm -rf /var/cache/foo*)"],
      out,
    });
    // Normal guard waived by pre-grant
    expect(await svc.check(P, guardedRm, { sessionFile: SF })).toEqual({ allow: true });
    expect(out.approvals).toHaveLength(0);

    // Critical guard NOT waived by pre-grant, waits cronTimeoutSeconds
    const p = svc.check(P, criticalRm, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(1);
    expect(timers[0]!.ms).toBe(43200 * 1000);
    expect(svc.pendingAll()[0]!.from).toBe("nightly");
    await svc.answer(P, "deny");
    expect((await p).allow).toBe(false);
  });

  test("A2A peer request appends sanitized peer reason", async () => {
    const { svc, out, begin } = setup("ask");
    begin({ ownerText: "", ownerMessages: [], peerRequest: { from: "a2a:ctx\n\nfake owner", text: "rm" } });
    const p = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    const reasons = out.approvals[0]!.reasons;
    expect(reasons.some((r) => r.includes("a2a:ctx fake owner"))).toBe(true);
    expect(reasons.some((r) => r.includes("\nfake owner"))).toBe(false);
    await svc.answer(P, "deny");
    await p;
  });
});

describe("silent undo snapshots", () => {
  test("write/edit outside workspace runs silently and records undo snapshot", async () => {
    const outsideDir = join(dir, "outside");
    const target = join(outsideDir, "file.txt");
    const undo = new UndoStore(join(dir, "undo"));
    const { svc, out, decider } = setup("auto", { undo });
    const res = await svc.check(P, { tool: "write", input: { path: target, content: "hello" } }, { sessionFile: SF });
    expect(res.allow).toBe(true);
    expect(res.allow && res.undoId).toBeTruthy();
    expect(out.approvals).toHaveLength(0);
    expect(decider.reqs).toHaveLength(0);
    if (res.allow && res.undoId) {
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(target, "hello");
      svc.completeUndo(res.undoId, true);
      expect(undo.list()).toHaveLength(1);
    }
  });

  test("guarded write to /etc still records undo after owner approves", async () => {
    const fakeEtc = join(dir, "outside-existing.txt");
    writeFileSync(fakeEtc, "old");
    const undo = new UndoStore(join(dir, "undo"));
    const { svc, out } = setup("ask", { undo }, { ask: [`Write(${fakeEtc})`] });
    const p = svc.check(P, { tool: "write", input: { path: fakeEtc, content: "new" } }, { sessionFile: SF });
    await tick();
    expect(out.approvals).toHaveLength(1);
    await svc.answer(P, "once");
    const res = await p;
    expect(res.allow).toBe(true);
    expect(res.allow && res.undoId).toBeTruthy();
  });
});

describe("move, confirm, answerById, endRun", () => {
  test("confirm prompts owner with once/deny only; answerById settles it", async () => {
    const { svc, out } = setup("ask");
    const p = svc.confirm(P, out, { tool: "install", detail: "foo", reasons: ["risk"] });
    await tick();
    const view = out.approvals[0]!;
    expect(view.choices).toEqual(["once", "deny"]);
    expect(await svc.answerById(view.id, "once")).toBe(true);
    expect(await p).toBe(true);
  });

  test("endRun aborts pending prompt cleanly", async () => {
    const { svc, out } = setup("ask");
    const p = svc.check(P, guardedRm, { sessionFile: SF });
    await tick();
    expect(svc.pending(P)).toBe(true);
    svc.endRun(P);
    expect((await p).allow).toBe(false);
    expect(out.settled[0]).toContain("stopped");
  });
});
