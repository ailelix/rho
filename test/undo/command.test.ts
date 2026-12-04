import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { undoCommand } from "../../src/undo/command.ts";
import { UndoStore } from "../../src/undo/store.ts";

let dir: string;
let store: UndoStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-undo-cmd-"));
  store = new UndoStore(join(dir, "undo"), { now: () => 2_000_000 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const record = (name: string, sessionId: string, before: string | undefined, after: string): string => {
  const path = join(dir, name);
  if (before !== undefined) writeFileSync(path, before);
  const id = store.take({ path, sessionId })!;
  writeFileSync(path, after);
  store.complete(id, true);
  return id;
};

const run = (args: string, sessionId = "s1") =>
  undoCommand({ store, args, sessionId, titleOf: (id) => (id === "s1" ? "Project" : undefined) });

describe("/undo", () => {
  test("bare undo reverts this session's latest record", () => {
    const first = record("a.txt", "s1", "old", "new");
    record("b.txt", "s2", "theirs", "changed");
    expect(run("")).toContain("Restored");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("old");
    expect(store.find(first)).toHaveProperty("error");
    expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("changed");
  });

  test("undo <id> reverts one record", () => {
    const id = record("a.txt", "s1", "old", "new");
    expect(run(id.slice(0, 8))).toContain(`Restored ${join(dir, "a.txt")}`);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("old");
  });

  test("a changed file is refused, and force reverts it", () => {
    const id = record("a.txt", "s1", "old", "new");
    writeFileSync(join(dir, "a.txt"), "changed later");
    const refused = run(id);
    expect(refused).toContain("changed since that write");
    expect(refused).toContain(`/undo ${id} force`);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("changed later");
    expect(run(`${id} force`)).toContain("Restored");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("old");
  });

  test("undoing a created file deletes it", () => {
    const id = record("new.txt", "s1", undefined, "written");
    expect(run(id)).toContain("Deleted");
    expect(() => readFileSync(join(dir, "new.txt"), "utf8")).toThrow();
  });

  test("list shows id, time, path and session title", () => {
    const id = record("a.txt", "s1", "old", "new");
    const listed = run("list");
    expect(listed).toContain(`- ${id.slice(0, 8)}  1970-01-01 00:33`);
    expect(listed).toContain(join(dir, "a.txt"));
    expect(listed).toContain("(Project)");
  });

  test("unknown ids and bad arguments", () => {
    expect(run("nope")).toBe("No undo record nope.");
    expect(run("a b c")).toBe("Usage: /undo [list | <id> [force]]");
    expect(run("list", undefined as unknown as string)).toContain("No undo records.");
    expect(run("list extra")).toBe("Usage: /undo [list | <id> [force]]");
    expect(undoCommand({ store, args: "", titleOf: () => undefined })).toBe("No session.");
  });
});
