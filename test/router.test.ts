import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry, v1Commands } from "../src/gateway/commands.ts";
import type { Place } from "../src/gateway/platform.ts";
import { Router, type RouterOptions } from "../src/gateway/router.ts";
import { FakeAgent, memStore, recorder } from "./fakes.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const other: Place = { platform: "discord", key: "c2", title: "t2" };
const storeKey = (p: Place) => `${p.platform}:${p.key}`;
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };

const runs = { maxTurns: 200, maxMinutes: 20, progressEvery: 10, cleanupProgress: false, busyInput: "steer" as "steer" | "queue" };
const sessions = { idleDisposeMinutes: 30, compactAtTokens: 120000 };
const primary = { provider: "p", model: "a" };
const fallback = { provider: "p", model: "b" };

async function waitFor(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(cond()).toBe(true);
}

function setup(over: { runs?: Partial<typeof runs>; sessions?: Partial<typeof sessions>; fallback?: boolean; opts?: Partial<RouterOptions> } = {}) {
  const store = memStore();
  const prepared = new Map<string, FakeAgent[]>();
  const opened: FakeAgent[] = [];
  const openCalls: { sessionFile: string | undefined; override: string | null }[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const clock = { t: 1_000_000 };
  const commands = new CommandRegistry();
  for (const c of v1Commands()) commands.register(c);
  const router = new Router({
    store,
    open: async (p, sessionFile, override) => {
      openCalls.push({ sessionFile, override });
      const a = prepared.get(p.key)?.shift() ?? new FakeAgent();
      opened.push(a);
      return a;
    },
    defaultRole: { primary, fallback: over.fallback ? [fallback] : [] },
    runs: { ...runs, ...over.runs },
    sessions: { ...sessions, ...over.sessions },
    commands,
    now: () => clock.t,
    after: (fn, ms) => { const t = { fn, ms }; timers.push(t); return () => { timers.splice(timers.indexOf(t), 1); }; },
    log: quiet,
    ...over.opts,
  });
  const next = (key = "c1") => {
    const a = new FakeAgent();
    prepared.set(key, [...(prepared.get(key) ?? []), a]);
    return a;
  };
  return { router, store, next, opened, openCalls, timers, clock };
}

describe("Router", () => {
  test("posts the assistant text", async () => {
    const h = setup();
    h.next().replyWith("hello");
    const out = recorder();
    await h.router.message(place, out, "hi");
    await h.router.whenIdle(place);
    expect(out.replies).toEqual(["hello"]);
    expect(out.finished).toEqual([true]);
    expect(out.typings).toBeGreaterThan(0);
    expect(h.store.get(storeKey(place))?.sessionFile).toBe("/virtual/session.jsonl");
  });

  test("steers while streaming in steer mode", async () => {
    const h = setup();
    const a = h.next();
    const hold = a.hold();
    const out = recorder();
    await h.router.message(place, out, "a");
    await waitFor(() => a.isStreaming);
    await h.router.message(place, out, "b");
    hold.release("done");
    await h.router.whenIdle(place);
    expect(out.replies).toEqual(["done"]);
    expect(a.steered).toEqual(["b"]);
    expect(out.acks).toEqual(["steered"]);
  });

  test("queues while streaming in queue mode", async () => {
    const h = setup({ runs: { busyInput: "queue" } });
    const a = h.next();
    const hold = a.hold();
    a.replyWith("second");
    const out = recorder();
    await h.router.message(place, out, "a");
    await waitFor(() => a.isStreaming);
    await h.router.message(place, out, "b");
    hold.release("first");
    await h.router.whenIdle(place);
    expect(a.prompts).toEqual(["a", "b"]);
    expect(out.acks).toEqual(["queued"]);
    expect(out.replies).toEqual(["first", "second"]);
  });

  test("a message after streaming but before the reply is posted is the next run", async () => {
    const h = setup();
    const a = h.next();
    a.replyWith("one").replyWith("two");
    const out = recorder();
    const gate = out.blockReplies();
    await h.router.message(place, out, "a");
    await waitFor(() => a.prompts.length === 1 && !a.isStreaming);
    await h.router.message(place, out, "b");
    expect(a.steered).toEqual([]);
    gate.release();
    await h.router.whenIdle(place);
    expect(a.prompts).toEqual(["a", "b"]);
    expect(out.replies).toEqual(["one", "two"]);
  });

  test("different places run in parallel", async () => {
    const h = setup();
    const a = h.next("c1");
    const b = h.next("c2");
    const hold = a.hold();
    b.replyWith("b-done");
    const o1 = recorder();
    const o2 = recorder();
    await h.router.message(place, o1, "x");
    await waitFor(() => a.isStreaming);
    await h.router.message(other, o2, "y");
    await h.router.whenIdle(other);
    expect(o2.replies).toEqual(["b-done"]);
    expect(o1.replies).toEqual([]);
    hold.release("a-done");
    await h.router.whenIdle(place);
    expect(o1.replies).toEqual(["a-done"]);
  });

  test("reopens the stored session file; a missing file starts fresh", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-router-"));
    const file = join(dir, "s.jsonl");
    writeFileSync(file, "");
    const h = setup();
    h.store.setSession(storeKey(place), file);
    h.store.setSession(storeKey(other), join(dir, "missing.jsonl"));
    h.store.setModelOverride(storeKey(place), "x/y");
    await h.router.message(place, recorder(), "hi");
    await h.router.whenIdle(place);
    await h.router.message(other, recorder(), "hi");
    await h.router.whenIdle(other);
    expect(h.openCalls).toEqual([{ sessionFile: file, override: "x/y" }, { sessionFile: undefined, override: null }]);
  });

  test("error, aborted and empty notices", async () => {
    const h = setup();
    const a = h.next();
    a.failWith("boom");
    const hold = a.hold();
    a.addsNothing();
    const out = recorder();
    await h.router.message(place, out, "1");
    await h.router.whenIdle(place);
    await h.router.message(place, out, "2");
    await waitFor(() => a.isStreaming);
    expect(await h.router.stop(place)).toBe(true);
    await h.router.whenIdle(place);
    void hold;
    await h.router.message(place, out, "3");
    await h.router.whenIdle(place);
    expect(out.replies).toEqual(["⚠️ Something went wrong: boom", "Stopped.", "Done (no text reply)."]);
    expect(out.finished).toEqual([false, false, false]);
  });

  test("an exception in a run is reported and does not break the queue", async () => {
    const h = setup();
    const a = h.next();
    a.script(() => { throw new Error("kaput"); }).replyWith("fine");
    const out = recorder();
    await h.router.message(place, out, "1");
    await h.router.message(place, out, "2");
    await h.router.whenIdle(place);
    expect(out.replies).toEqual(["⚠️ Something went wrong: kaput", "fine"]);
  });

  test("fallback continues on the next model", async () => {
    const h = setup({ fallback: true });
    const a = h.next();
    a.failWith("429").replyWith("ok");
    const out = recorder();
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(a.models).toEqual(["p/b"]);
    expect(a.prompts[1]).toBe("The previous model failed (429). Continue the task.");
    expect(out.replies).toEqual(["ok"]);
    expect(out.finished).toEqual([true]);
  });

  test("a fallback re-prompt continues the turn count", async () => {
    const h = setup({ fallback: true, runs: { maxTurns: 3 } });
    const a = h.next();
    a.script((ag, _t, ev) => {
      ev?.onTurnEnd?.(1);
      ev?.onTurnEnd?.(2);
      ag.messages.push({ role: "assistant", content: [], stopReason: "error", errorMessage: "429" });
    }).turns(1);
    const out = recorder();
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(a.aborted).toBe(1);
    expect(out.replies[0]!.endsWith("⏹️ Stopped: reached 3 turns.")).toBe(true);
  });

  test("max_turns stops the run with partial text and the notice", async () => {
    const h = setup();
    const a = h.next();
    a.turns(200, "bash", { command: "ls" }, "partial");
    const out = recorder();
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(a.aborted).toBe(1);
    expect(out.replies).toEqual(["partial\n\n⏹️ Stopped: reached 200 turns."]);
    expect(out.finished).toEqual([false]);
  });

  test("max_turns 0 means unlimited", async () => {
    const h = setup({ runs: { maxTurns: 0 } });
    const a = h.next();
    a.turns(250);
    const out = recorder();
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(a.aborted).toBe(0);
    expect(out.replies).toEqual(["done"]);
    expect(out.progressLines[0]).toBe("10/∞: bash {}");
  });

  test("max_minutes aborts via the injected timer; 0 sets no timer", async () => {
    const h = setup();
    const a = h.next();
    a.hold();
    const out = recorder();
    await h.router.message(place, out, "go");
    await waitFor(() => a.isStreaming);
    expect(h.timers.map((t) => t.ms)).toEqual([20 * 60_000]);
    h.timers[0]!.fn();
    await h.router.whenIdle(place);
    expect(out.replies).toEqual(["Done (no text reply).\n\n⏹️ Stopped: reached 20 minutes."]);
    expect(out.finished).toEqual([false]);

    const z = setup({ runs: { maxMinutes: 0 } });
    z.next().replyWith("x");
    await z.router.message(place, recorder(), "go");
    await z.router.whenIdle(place);
    expect(z.timers).toEqual([]);
  });

  test("progress every N turns", async () => {
    const h = setup();
    h.next().turns(25, "bash", { command: "ls" });
    const out = recorder();
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(out.progressLines).toEqual(["10/200: bash ls", "20/200: bash ls"]);
  });

  test("progress_every 0 disables progress", async () => {
    const h = setup({ runs: { progressEvery: 0 } });
    h.next().turns(25, "bash", { command: "ls" });
    const out = recorder();
    await h.router.message(place, out, "go");
    await h.router.whenIdle(place);
    expect(out.progressLines).toEqual([]);
    expect(out.replies).toEqual(["done"]);
  });

  test("compacts above compactAtTokens", async () => {
    const h = setup({ sessions: { compactAtTokens: 1000 } });
    const a = h.next();
    a.tokens = 1001;
    await h.router.message(place, recorder(), "go");
    await h.router.whenIdle(place);
    expect(a.compacted).toBe(1);
    a.tokens = 1000;
    await h.router.message(place, recorder(), "go");
    await h.router.whenIdle(place);
    expect(a.compacted).toBe(1);
  });

  test("compactAtTokens 0 disables early compaction", async () => {
    const h = setup({ sessions: { compactAtTokens: 0 } });
    const a = h.next();
    a.tokens = 999_999;
    await h.router.message(place, recorder(), "go");
    await h.router.whenIdle(place);
    expect(a.compacted).toBe(0);
  });

  test("idle agents are disposed and reopened", async () => {
    const h = setup();
    const a = h.next();
    await h.router.message(place, recorder(), "go");
    await h.router.whenIdle(place);
    h.clock.t += 29 * 60_000;
    h.router.sweepIdle();
    expect(a.disposed).toBe(false);
    h.clock.t += 2 * 60_000;
    h.router.sweepIdle();
    expect(a.disposed).toBe(true);
    const out = recorder();
    await h.router.message(place, out, "again");
    await h.router.whenIdle(place);
    expect(h.opened.length).toBe(2);
    expect(out.replies).toEqual(["ok"]);
  });

  test("/model sets, shows and resets the session model", async () => {
    const h = setup();
    const a = h.next();
    const out = recorder();
    await h.router.message(place, out, "hi");
    await h.router.whenIdle(place);
    await h.router.message(place, out, "/model");
    await h.router.message(place, out, "/model q/z:high");
    await h.router.message(place, out, "/model");
    await h.router.message(place, out, "/model reset");
    expect(out.replies).toEqual([
      "ok",
      "Model: fake/model",
      "Model for this session: q/z:high",
      "Model: q/z:high (session override)",
      "Model reset to p/a",
    ]);
    expect(a.models).toEqual(["q/z:high", "p/a"]);
    expect(h.store.get(storeKey(place))?.modelOverride).toBeNull();
  });

  test("/model returns errors instead of throwing", async () => {
    const h = setup();
    const a = h.next();
    const out = recorder();
    await h.router.message(place, out, "hi");
    await h.router.whenIdle(place);
    await h.router.message(place, out, "/model nonsense");
    a.setModelError = new Error("No usable model for q/z");
    await h.router.message(place, out, "/model q/z");
    expect(out.replies[1]).toContain('needs a provider');
    expect(out.replies[2]).toBe("No usable model for q/z");
    expect(h.store.get(storeKey(place))?.modelOverride ?? null).toBeNull();
  });

  test("/new disposes and clears store", async () => {
    const h = setup();
    const a = h.next();
    const out = recorder();
    await h.router.message(place, out, "hi");
    await h.router.whenIdle(place);
    await h.router.message(place, out, "/model q/z");
    await h.router.message(place, out, "/new");
    expect(a.disposed).toBe(true);
    const rec = h.store.get(storeKey(place));
    expect(rec?.sessionFile).toBeNull();
    expect(rec?.modelOverride).toBeNull();
    expect(out.replies.at(-1)).toBe("Started a fresh session.");
  });

  test("/queue and /steer via commands", async () => {
    const h = setup();
    const a = h.next();
    a.replyWith("idle-run");
    const out = recorder();
    await h.router.message(place, out, "/steer idle text");
    await h.router.whenIdle(place);
    expect(a.prompts).toEqual(["idle text"]);
    const hold2 = a.hold();
    a.replyWith("queued-run");
    await h.router.message(place, out, "second");
    await waitFor(() => a.isStreaming);
    await h.router.message(place, out, "/steer nudge");
    await h.router.message(place, out, "/queue later");
    hold2.release("r2");
    await h.router.whenIdle(place);
    expect(a.steered).toEqual(["nudge"]);
    expect(a.prompts).toEqual(["idle text", "second", "later"]);
    expect(out.acks).toEqual(["steered", "queued"]);
  });

  test("shutdown posts the restart notice where a run is active", async () => {
    const h = setup();
    const a = h.next();
    a.hold();
    const b = h.next("c2");
    const out = recorder();
    const idleOut = recorder();
    await h.router.message(place, out, "go");
    await h.router.message(other, idleOut, "quick");
    await h.router.whenIdle(other);
    await waitFor(() => a.isStreaming);
    await h.router.shutdown();
    expect(out.replies).toEqual(["rho is restarting; this run was interrupted."]);
    expect(idleOut.replies).toEqual(["ok"]);
    expect(a.aborted).toBe(1);
    expect(a.disposed && b.disposed).toBe(true);
  });
});
