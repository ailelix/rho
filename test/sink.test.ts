import { expect, test } from "bun:test";
import { SessionSink } from "../src/gateway/sink";
import type { ApprovalView } from "../src/gateway/platform";
import { recorder } from "./fakes";

const view: ApprovalView = { id: "1", tool: "bash", detail: "ls", reasons: [], alwaysRules: [], choices: ["once", "deny"] };

test("attached forwards everything", async () => {
  const r = recorder();
  const titles: string[] = [];
  (r as any).sessionTitle = (t: string) => titles.push(t);
  const s = new SessionSink();
  s.point({ kind: "attached", out: r });
  await s.reply("hi");
  await s.typing();
  await s.progress("p");
  await s.finishProgress(true);
  await s.ack("queued");
  s.sessionTitle("T");
  await s.approval(view);
  expect(r.replies).toEqual(["hi"]);
  expect(r.typings).toBe(1);
  expect(r.progressLines).toEqual(["p"]);
  expect(r.finished).toEqual([true]);
  expect(r.acks).toEqual(["queued"]);
  expect(titles).toEqual(["T"]);
  expect(r.approvals).toEqual([view]);
});

test("detached drops progress and typing, heads the reply", async () => {
  const r = recorder();
  const s = new SessionSink();
  s.point({ kind: "detached", out: r, short: () => "a3f9", title: () => "整理日程" });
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

test("detached labels approval views", async () => {
  const r = recorder();
  const s = new SessionSink();
  s.point({ kind: "detached", out: r, short: () => "a3f9", title: () => "整理日程" });
  await s.approval(view);
  expect(r.approvals[0]).toEqual({ ...view, session: { short: "a3f9", title: "整理日程" } });
});

test("repointing mid-run sends later calls to the new target", async () => {
  const a = recorder();
  const b = recorder();
  const s = new SessionSink();
  s.point({ kind: "attached", out: a });
  await s.reply("one");
  s.point({ kind: "attached", out: b });
  await s.reply("two");
  expect(a.replies).toEqual(["one"]);
  expect(b.replies).toEqual(["two"]);
});

test("with no mode, approval throws", async () => {
  const s = new SessionSink();
  await s.reply("x");
  await s.typing();
  await expect(s.approval(view)).rejects.toThrow("nobody is present to give it");
});

test("a detached short that lengthens later shows the new value", async () => {
  const r = recorder();
  const s = new SessionSink();
  let short = "a3f9";
  s.point({ kind: "detached", out: r, short: () => short, title: () => "T" });
  await s.reply("one");
  short = "a3f9c";
  await s.reply("two");
  await s.approval(view);
  expect(r.replies).toEqual(["**T** (a3f9)\n\none", "**T** (a3f9c)\n\ntwo"]);
  expect(r.approvals[0]!.session).toEqual({ short: "a3f9c", title: "T" });
});
