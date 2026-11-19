import { describe, expect, test } from "bun:test";
import type { ApprovalView } from "../src/gateway/platform.ts";
import { approvalButtonId, approvalButtons, approvalText, parseApprovalButton } from "../src/platforms/discord/approval.ts";

const view = (o: Partial<ApprovalView> = {}): ApprovalView => ({
  id: "abc", tool: "bash", detail: "rm -rf build", reasons: ["recursive deletion"],
  alwaysRules: ["Bash(rm -rf*)"], choices: ["once", "session", "always", "deny"], ...o,
});
const fences = (t: string) => t.split("\n").filter((l) => l.startsWith("```")).length;

describe("approvalText", () => {
  test("bash view", () => {
    const t = approvalText(view());
    expect(t).toContain("`bash`");
    expect(t).toContain("```\nrm -rf build\n```");
    expect(t).toContain("**Why:** recursive deletion");
    expect(t).toContain("**Always allow saves:** `Bash(rm -rf*)`");
    expect(t).toContain("`/approval [once|session|always]`");
  });
  test("once-only view", () => {
    const t = approvalText(view({ alwaysRules: [], choices: ["once", "deny"] }));
    expect(t).toContain("This call can only be allowed once.");
    expect(t).toContain("Buttons, `/approval`, `/deny`, or yes / no.");
  });
  test("escalated", () => {
    expect(approvalText(view({ escalated: "unsure" }))).toContain("**The approval model escalated:** unsure");
  });
  test("long detail is cut, hint stays", () => {
    const t = approvalText(view({ detail: "x".repeat(5000) }), "✅ Allowed once.");
    expect(t.length).toBeLessThanOrEqual(2000);
    expect(t).toContain("…\n```");
    expect(t).toContain("yes / no.");
    expect(t.endsWith("\n\n✅ Allowed once.")).toBe(true);
  });
  test("fence in detail stays balanced", () => {
    const t = approvalText(view({ detail: "echo ```hi```" }));
    expect(fences(t)).toBe(2);
    expect(t).toContain("`​`​`hi`​`​`");
  });
  test.each([3, 4, 5])("%d consecutive backticks cannot close the block", (n) => {
    const t = approvalText(view({ detail: `x ${"`".repeat(n)}y` }));
    expect(fences(t)).toBe(2);
    const inner = t.split("\n```\n")[1]!.split("\n```\n")[0]!;
    expect(inner).not.toContain("```");
  });
  test("outcome", () => {
    expect(approvalText(view(), "✅ Allowed once.").endsWith("\n\n✅ Allowed once.")).toBe(true);
  });
});

describe("approvalButtons", () => {
  test("four choices", () => {
    const c = approvalButtons(view()).toJSON().components as unknown as { custom_id: string; label: string; style: number }[];
    expect(c.map((b) => b.custom_id)).toEqual(["once", "session", "always", "deny"].map((x) => `rho-approval:abc:${x}`));
    expect(c.map((b) => b.label)).toEqual(["Allow once", "Allow for session", "Always allow", "Deny"]);
    expect(c.map((b) => b.style)).toEqual([3, 1, 2, 4]);
  });
  test("once-only", () => {
    expect(approvalButtons(view({ choices: ["once", "deny"] })).toJSON().components).toHaveLength(2);
  });
  test("id helper", () => expect(approvalButtonId("abc", "once")).toBe("rho-approval:abc:once"));
});

describe("parseApprovalButton", () => {
  test("valid and invalid", () => {
    expect(parseApprovalButton("rho-approval:abc:session")).toEqual({ id: "abc", choice: "session" });
    expect(parseApprovalButton("rho-approval:abc:maybe")).toBeNull();
    expect(parseApprovalButton("other:abc:once")).toBeNull();
    expect(parseApprovalButton("rho-approval::once")).toBeNull();
  });
});
