import { describe, expect, test } from "bun:test";
import type { AssistantMessage, Context, Model } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { decisionPrompt, parseDecision, RoleDecider, type DecisionRequest } from "../src/approval/decider.ts";

const req: DecisionRequest = {
  ownerMessages: ["清理 build 目录"],
  tool: "bash",
  detail: "rm -rf build",
  reasons: ["recursive deletion"],
  policy: "",
};

describe("parseDecision", () => {
  test("bare verdict", () => expect(parseDecision("APPROVE")).toEqual({ verdict: "APPROVE", reason: "" }));
  test("markdown and reason", () =>
    expect(parseDecision("**deny**: deletes the owner's files")).toEqual({ verdict: "DENY", reason: "deletes the owner's files" }));
  test("dash", () => expect(parseDecision("Escalate - unsure")).toEqual({ verdict: "ESCALATE", reason: "unsure" }));
  test("unclear", () => expect(parseDecision("I think it's fine")).toEqual({ verdict: "ESCALATE", reason: "unclear answer" }));
  test("fails closed when the verdict word continues", () => {
    for (const t of ["approve? I would deny", "APPROVED? No — DENY", "Approve_this"])
      expect(parseDecision(t)).toEqual({ verdict: "ESCALATE", reason: "unclear answer" });
  });
  test("em dash, period and bold", () => {
    expect(parseDecision("APPROVE — fine")).toEqual({ verdict: "APPROVE", reason: "fine" });
    expect(parseDecision("DENY.")).toEqual({ verdict: "DENY", reason: "" });
    expect(parseDecision("**APPROVE**")).toEqual({ verdict: "APPROVE", reason: "" });
  });
  test("reason cut to 200 and first line", () => {
    const d = parseDecision(`DENY: ${"x".repeat(300)}\nsecond`);
    expect(d.reason).toBe("x".repeat(200));
  });
});

describe("decisionPrompt", () => {
  test("user message layout", () => {
    const { user } = decisionPrompt({ ...req, ownerMessages: ["清理 build 目录", "second\nline"] });
    expect(user).toContain("The owner's messages in this run:\n> 清理 build 目录\n> second\n> line\n\nTool: bash");
    expect(user).toContain("Call:\nrm -rf build");
    expect(user).toContain("\n\nWhy it needs approval: recursive deletion");
  });
  test("policy block only when set", () => {
    expect(decisionPrompt(req).systemPrompt.endsWith("optionally followed by a colon and one short sentence.")).toBe(true);
    expect(decisionPrompt({ ...req, policy: "no network" }).systemPrompt.endsWith("\n\nThe owner's policy:\nno network")).toBe(true);
  });
  test("no other keys", () => expect(Object.keys(decisionPrompt(req)).sort()).toEqual(["systemPrompt", "user"]));
});

const model = { id: "m" } as unknown as Model<any>;
const runtime = { getModel: () => model } as unknown as ModelRuntime;
const ref = { provider: "p", model: "m" };
const reply = (text: string, stopReason = "stop", errorMessage?: string) =>
  ({ role: "assistant", content: [{ type: "text", text }], stopReason, errorMessage }) as unknown as AssistantMessage;

describe("RoleDecider", () => {
  test("returns the model's verdict", async () => {
    const d = new RoleDecider(runtime, ref, async () => reply("DENY: no"));
    expect(await d.decide(req)).toEqual({ verdict: "DENY", reason: "no" });
  });
  test("throw escalates", async () => {
    const d = new RoleDecider(runtime, ref, async () => { throw new Error("boom"); });
    expect(await d.decide(req)).toEqual({ verdict: "ESCALATE", reason: "approval model failed: boom" });
  });
  test("error stopReason escalates", async () => {
    const d = new RoleDecider(runtime, ref, async () => reply("", "error", "bad key"));
    expect(await d.decide(req)).toEqual({ verdict: "ESCALATE", reason: "approval model failed: bad key" });
  });
  test("timeout escalates and aborts", async () => {
    let seen: AbortSignal | undefined;
    const d = new RoleDecider(runtime, ref, (_m: Model<any>, _c: Context, s?: AbortSignal) => { seen = s; return new Promise<AssistantMessage>(() => {}); }, 20);
    const r = await d.decide(req);
    expect(r.verdict).toBe("ESCALATE");
    expect(r.reason).toStartWith("approval model failed:");
    expect(seen?.aborted).toBe(true);
  });
  test("passes the signal through", async () => {
    const ctl = new AbortController();
    let seen: AbortSignal | undefined;
    const d = new RoleDecider(runtime, ref, async (_m, _c, s) => { seen = s; return reply("APPROVE"); });
    await d.decide(req, ctl.signal);
    ctl.abort();
    expect(seen?.aborted).toBe(true);
  });
  test("unknown model escalates", async () => {
    const rt = { getModel: () => undefined } as unknown as ModelRuntime;
    const r = await new RoleDecider(rt, ref, async () => reply("APPROVE")).decide(req);
    expect(r.verdict).toBe("ESCALATE");
    expect(r.reason).toStartWith("approval model failed:");
  });
});
