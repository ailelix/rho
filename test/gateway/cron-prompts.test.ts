import { describe, expect, test } from "bun:test";
import type { ApprovalView } from "../../src/approval/view.ts";
import { promptOnlyOut } from "../../src/gateway/cron-prompts.ts";
import { recorder } from "../fakes.ts";

const view: ApprovalView = {
  id: "id1",
  tool: "bash",
  detail: "rm -rf build",
  reasons: ["recursive deletion"],
  choices: ["once", "deny"],
  alwaysRules: [],
};

describe("promptOnlyOut", () => {
  test("only approval prompts reach the place", async () => {
    const r = recorder();
    let attached = 0;
    r.attach = async () => { attached++; };
    const warns: string[] = [];
    const out = promptOnlyOut(r, (m) => warns.push(m));

    await out.reply("hello");
    await out.notice?.("note");
    await out.typing();
    await out.progress("step");
    await out.detail?.("tool");
    await out.finishProgress(true);
    await out.ack("queued");
    await out.attach("/tmp/file.png", "cap");
    out.status?.({ model: "p/a", contextTokens: 1, contextWindow: 10 });
    out.history?.([]);

    const h = await out.approval(view);
    await h.settle("✅ Allowed once.");

    expect(r.replies).toEqual([]);
    expect(r.progressLines).toEqual([]);
    expect(r.detailLines).toEqual([]);
    expect(r.acks).toEqual([]);
    expect(r.finished).toEqual([]);
    expect(r.typings).toBe(0);
    expect(r.statuses).toEqual([]);
    expect(attached).toBe(0);
    expect(r.approvals).toEqual([view]);
    expect(r.settled).toEqual(["✅ Allowed once."]);
    expect(out.secret).toBeUndefined();
    expect(out.canAskSecret?.() ?? false).toBe(false);
    expect(warns).toEqual([]);
  });

  test("with no place, approval returns a handle that does nothing, and warns", async () => {
    const warns: string[] = [];
    const out = promptOnlyOut(undefined, (m) => warns.push(m));
    const h = await out.approval(view);
    await expect(h.settle("x")).resolves.toBeUndefined();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("cron prompt not posted to its place");
  });

  test("a place that fails to post: approval returns a handle that does nothing, and warns", async () => {
    const r = recorder();
    r.approval = async () => { throw new Error("network down"); };
    const warns: string[] = [];
    const out = promptOnlyOut(r, (m) => warns.push(m));
    const h = await out.approval(view);
    await expect(h.settle("x")).resolves.toBeUndefined();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("cron prompt not posted to its place");
    expect(warns[0]).toContain("network down");
  });
});
