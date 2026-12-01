import { describe, expect, test } from "bun:test";
import { SessionSink } from "../../src/gateway/sink";
import type { ApprovalView } from "../../src/approval/view.ts";
import { recorder } from "../fakes";

const label = () => ({ short: "a3f9", title: "整理日程" });
const view: ApprovalView = { id: "1", tool: "bash", detail: "ls", reasons: [], alwaysRules: [], choices: ["once", "deny"] };

test("attached forwards everything", async () => {
  const r = recorder();
  const s = new SessionSink(label);
  s.point({ kind: "attached", out: r });
  await s.reply("hi");
  await s.typing();
  await s.progress("p");
  await s.finishProgress(true);
  await s.ack("queued");
  await s.approval(view);
  expect(r.replies).toEqual(["hi"]);
  expect(r.typings).toBe(1);
  expect(r.progressLines).toEqual(["p"]);
  expect(r.finished).toEqual([true]);
  expect(r.acks).toEqual(["queued"]);
  expect(r.approvals).toEqual([{ ...view, session: label(), attached: true }]);
});

test("detached drops progress and typing, heads the reply", async () => {
  const r = recorder();
  const s = new SessionSink(label);
  s.point({ kind: "detached", out: r });
  await s.typing();
  await s.progress("p");
  await s.finishProgress(true);
  await s.ack("steered");
  await s.reply("done");
  expect(r.typings).toBe(0);
  expect(r.progressLines).toEqual([]);
  expect(r.finished).toEqual([]);
  expect(r.acks).toEqual([]);
  expect(r.replies).toEqual(["**整理日程** (a3f9)\n\ndone"]);
});

test("an attached prompt carries its session and attached: true", async () => {
  const r = recorder();
  const s = new SessionSink(label);
  s.point({ kind: "attached", out: r });
  await s.approval(view);
  expect(r.approvals[0]).toEqual({ ...view, session: { short: "a3f9", title: "整理日程" }, attached: true });
});

test("a detached prompt carries its session and attached: false", async () => {
  const r = recorder();
  const s = new SessionSink(label);
  s.point({ kind: "detached", out: r });
  await s.approval(view);
  expect(r.approvals[0]).toEqual({ ...view, session: { short: "a3f9", title: "整理日程" }, attached: false });
});

test("through() labels as the given mode without repointing", async () => {
  const a = recorder();
  const b = recorder();
  const s = new SessionSink(label);
  const detached = { kind: "detached", out: a } as const;
  s.point(detached);
  await s.through({ kind: "attached", out: b }).approval(view);
  expect(b.approvals).toEqual([{ ...view, session: label(), attached: true }]);
  expect(a.approvals).toEqual([]);
  expect(s.mode).toBe(detached);
});

test("the label is read at each use", async () => {
  const r = recorder();
  let title = "one";
  const s = new SessionSink(() => ({ short: "a3f9", title }));
  s.point({ kind: "detached", out: r });
  title = "two";
  await s.reply("x");
  expect(r.replies).toEqual(["**two** (a3f9)\n\nx"]);
});

test("repointing mid-run sends later calls to the new target", async () => {
  const a = recorder();
  const b = recorder();
  const s = new SessionSink(label);
  s.point({ kind: "attached", out: a });
  await s.reply("one");
  s.point({ kind: "attached", out: b });
  await s.reply("two");
  expect(a.replies).toEqual(["one"]);
  expect(b.replies).toEqual(["two"]);
});

test("with no mode, approval throws", async () => {
  const s = new SessionSink(label);
  await s.reply("x");
  await s.typing();
  await expect(s.approval(view)).rejects.toThrow("nobody is present to give it");
});

test("a detached short that lengthens later shows the new value", async () => {
  const r = recorder();
  let short = "a3f9";
  const s = new SessionSink(() => ({ short, title: "T" }));
  s.point({ kind: "detached", out: r });
  await s.reply("one");
  short = "a3f9c";
  await s.reply("two");
  await s.approval(view);
  expect(r.replies).toEqual(["**T** (a3f9)\n\none", "**T** (a3f9c)\n\ntwo"]);
  expect(r.approvals[0]!.session).toEqual({ short: "a3f9c", title: "T" });
});

test("a following sink reads the leader's mode live, forwards only approvals, labelled with its own session", async () => {
  const a = recorder();
  const b = recorder();
  let lead: { kind: "attached" | "detached"; out: typeof a } | undefined = { kind: "attached", out: a };
  const s = new SessionSink(() => ({ short: "sub1", title: "sub" }), () => lead);
  s.point({ kind: "attached", out: b });
  await s.reply("r");
  await s.progress("p");
  await s.finishProgress(true);
  await s.typing();
  await s.ack("queued");
  await s.attach("/x");
  expect([a.replies, a.progressLines, a.finished, a.typings, a.acks, b.replies]).toEqual([[], [], [], 0, [], []]);
  await s.approval(view);
  expect(a.approvals).toEqual([{ ...view, session: { short: "sub1", title: "sub" }, attached: true }]);
  lead = { kind: "detached", out: b };
  expect(s.mode).toBe(lead);
  await s.approval(view);
  expect(b.approvals[0]!.attached).toBe(false);
  lead = undefined;
  await expect(s.approval(view)).rejects.toThrow("nobody is present");
});

describe("secret (T12)", () => {
  test("forwards to wherever the session's prompts go, in both modes and through a following sink", async () => {
    const a = recorder();
    const sink = new SessionSink(() => ({ short: "a3f9", title: "T" }));
    sink.point({ kind: "attached", out: a });
    await sink.secret!("DOCS_TOKEN");
    expect(a.secretCalls).toEqual(["DOCS_TOKEN"]);

    const b = recorder();
    sink.point({ kind: "detached", out: b });
    await sink.secret!("OTHER");
    expect(b.secretCalls).toEqual(["OTHER"]);

    // A following sink (a subagent's) forwards too, to the leader's mode.
    const leader = new SessionSink(() => ({ short: "a3f9", title: "T" }));
    leader.point({ kind: "attached", out: a });
    const follower = new SessionSink(() => ({ short: "b111", title: "Sub" }), () => leader.mode);
    await follower.secret!("SUB_TOKEN");
    expect(a.secretCalls).toEqual(["DOCS_TOKEN", "SUB_TOKEN"]);
  });

  test("canAskSecret() reflects the current mode's secret capability live", () => {
    const withSecret = recorder();
    const { secret: _omit, ...withoutSecret } = recorder();
    const sink = new SessionSink(() => ({ short: "a3f9", title: "T" }));
    expect(sink.canAskSecret()).toBe(false);

    sink.point({ kind: "attached", out: withoutSecret });
    expect(sink.canAskSecret()).toBe(false);

    sink.point({ kind: "detached", out: withSecret });
    expect(sink.canAskSecret()).toBe(true);

    sink.point({ kind: "attached", out: withoutSecret });
    expect(sink.canAskSecret()).toBe(false);

    const follower = new SessionSink(() => ({ short: "b111", title: "Sub" }), () => sink.mode);
    expect(follower.canAskSecret()).toBe(false);
    sink.point({ kind: "attached", out: withSecret });
    expect(follower.canAskSecret()).toBe(true);
  });
});

test("a notice goes to the platform's notice, else it is posted as a reply", async () => {
  const plain = recorder();
  const a = new SessionSink(label);
  a.point({ kind: "attached", out: plain });
  await a.notice("MCP servers:\n  gitea: connected (21 tools)");
  expect(plain.replies).toEqual(["MCP servers:\n  gitea: connected (21 tools)"]);

  const notices: string[] = [];
  const styled = { ...recorder(), notice: async (t: string) => { notices.push(t); } };
  const b = new SessionSink(label);
  b.point({ kind: "attached", out: styled });
  await b.notice("n");
  expect(notices).toEqual(["n"]);
  expect(styled.replies).toEqual([]);

  const d = new SessionSink(label);
  d.point({ kind: "detached", out: styled });
  await d.notice("n2");
  expect(notices).toEqual(["n"]);
  expect(styled.replies).toEqual(["**整理日程** (a3f9)\n\nn2"]);
});
