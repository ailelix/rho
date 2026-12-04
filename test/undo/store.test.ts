import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Bytes, UndoStore } from "../../src/undo/store.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-undo-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const file = (name: string, content: string) => {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
};

describe("UndoStore", () => {
  test("records an existing file's bytes and its hash after the write", () => {
    const p = file("a.txt", "old");
    const store = new UndoStore(join(dir, "undo"));
    const id = store.take({ path: p, sessionId: "s1", runId: "r1" })!;
    expect(id).toBeString();
    writeFileSync(p, "new");
    store.complete(id, true);

    const [record] = store.list();
    expect(record).toMatchObject({ id, sessionId: "s1", runId: "r1", path: p, hasBefore: true, afterHash: sha256Bytes(Buffer.from("new")) });
    expect(record!.bytes).toBe(3);
  });

  test("a file that did not exist restores by deleting it", () => {
    const p = join(dir, "new.txt");
    const store = new UndoStore(join(dir, "undo"));
    const id = store.take({ path: p })!;
    writeFileSync(p, "written");
    store.complete(id, true);
    expect(store.list()[0]).toMatchObject({ hasBefore: false, bytes: 0 });

    expect(store.revert(id)).toEqual({ ok: true, path: p, deleted: true });
    expect(existsSync(p)).toBe(false);
    expect(store.list()).toEqual([]);
  });

  test("a file over the snapshot limit gets no record", () => {
    const p = join(dir, "big.bin");
    writeFileSync(p, Buffer.alloc(10 * 1024 * 1024 + 1));
    const store = new UndoStore(join(dir, "undo"));
    expect(store.canSnapshot(p)).toBe(false);
    expect(store.take({ path: p })).toBeUndefined();
    expect(store.list()).toEqual([]);
  });

  test("a failed tool removes the record", () => {
    const p = file("a.txt", "old");
    const store = new UndoStore(join(dir, "undo"));
    const id = store.take({ path: p })!;
    store.complete(id, false);
    expect(store.list()).toEqual([]);
  });

  test("retention drops records older than 7 days", () => {
    let now = 1_000_000;
    const store = new UndoStore(join(dir, "undo"), { now: () => now });
    const old = store.take({ path: file("old.txt", "old") })!;
    now += 8 * 24 * 60 * 60 * 1000;
    const fresh = store.take({ path: file("fresh.txt", "fresh") })!;
    expect(store.list().map((r) => r.id)).toEqual([fresh]);
    expect(store.find(old)).toMatchObject({ error: `No undo record ${old}.` });
  });

  test("retention drops the oldest until the total fits", () => {
    const store = new UndoStore(join(dir, "undo"), { maxBytes: 1000 });
    const a = store.take({ path: file("a.txt", "a".repeat(600)) })!;
    const b = store.take({ path: file("b.txt", "b".repeat(600)) })!;
    expect(store.list().map((r) => r.id)).toEqual([b]);
    expect(store.find(a)).toHaveProperty("error");
  });

  test("revert refuses a changed file, and force overrides it", () => {
    const p = file("a.txt", "old");
    const store = new UndoStore(join(dir, "undo"));
    const id = store.take({ path: p })!;
    writeFileSync(p, "after the write");
    store.complete(id, true);
    writeFileSync(p, "changed later");

    expect(store.revert(id)).toEqual({ ok: false, why: `${p} changed since that write` });
    expect(readFileSync(p, "utf8")).toBe("changed later");
    expect(store.revert(id, true)).toEqual({ ok: true, path: p, deleted: false });
    expect(readFileSync(p, "utf8")).toBe("old");
  });

  test("records survive a restart", () => {
    const p = file("a.txt", "old");
    const first = new UndoStore(join(dir, "undo"));
    const id = first.take({ path: p })!;
    writeFileSync(p, "new");
    first.complete(id, true);

    const reopened = new UndoStore(join(dir, "undo"));
    expect(reopened.list()[0]).toMatchObject({ id, path: p, hasBefore: true });
    expect(reopened.revert(id)).toEqual({ ok: true, path: p, deleted: false });
    expect(readFileSync(p, "utf8")).toBe("old");
  });

  test("a write through a resolved path records the target", () => {
    const target = file("real.txt", "old");
    mkdirSync(join(dir, "links"));
    const link = join(dir, "links", "a.txt");
    symlinkSync(target, link);
    const store = new UndoStore(join(dir, "undo"), { resolvePath: realpathSync });
    expect(store.take({ path: link })).toBeString();
    expect(store.list()[0]!.path).toBe(target);
  });
});
