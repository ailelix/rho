import { describe, expect, test } from "bun:test";
import { openDb } from "../../src/store/db.ts";
import { ApprovalRecordStore } from "../../src/store/approvals.ts";

describe("ApprovalRecordStore", () => {
  test("keeps each call's decision, cuts its detail to 500 characters and lists by run", () => {
    const db = openDb(":memory:");
    const store = new ApprovalRecordStore(db);
    store.add({ runId: "r1", sessionId: "s1", place: "discord:dm", at: 10, tool: "bash", detail: "a".repeat(700), outcome: "allowed once", decidedBy: "owner" });
    store.add({ runId: "r1", sessionId: "s1", place: "discord:dm", at: 20, tool: "write", detail: "x", outcome: "denied by the model", decidedBy: "model", reason: "not asked" });
    store.add({ runId: "r2", place: "web:web", at: 30, tool: "bash", detail: "ls", outcome: "denied (rule)", decidedBy: "rule", reason: "it matches the deny rule" });

    const rows = store.listByRun("r1");
    expect(rows.map((r) => `${r.tool}:${r.decidedBy}:${r.outcome}`)).toEqual(["bash:owner:allowed once", "write:model:denied by the model"]);
    expect(rows[0]!.detail).toHaveLength(500);
    expect(rows[1]!.reason).toBe("not asked");
    expect(store.listByRun("r2")[0]).toMatchObject({ place: "web:web", decidedBy: "rule" });
    expect(store.listByRun("nope")).toEqual([]);

    expect([...store.countsByRun(["r1", "r2", "r3"])]).toEqual([["r1", 2], ["r2", 1]]);
    db.close();
  });

  test("prunes records older than a cutoff", () => {
    const db = openDb(":memory:");
    const store = new ApprovalRecordStore(db);
    store.add({ runId: "old", place: "p", at: 100, tool: "bash", detail: "x", outcome: "denied", decidedBy: "none" });
    store.add({ runId: "new", place: "p", at: 200, tool: "bash", detail: "x", outcome: "denied", decidedBy: "none" });
    expect(store.pruneBefore(150)).toBe(1);
    expect(store.listByRun("old")).toEqual([]);
    expect(store.listByRun("new")).toHaveLength(1);
    db.close();
  });
});
