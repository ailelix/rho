import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { memoryPaths, type MemoryLimits } from "../../src/memory/files.ts";
import { memoryCapDenial, noteDenial, validateNote } from "../../src/memory/guard.ts";

let dir: string;
let paths: ReturnType<typeof memoryPaths>;
const limits: MemoryLimits = { memoryBytes: 100, userBytes: 50 };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-guard-")); paths = memoryPaths(dir); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = () => ({ paths, limits, workspace: join(dir, "ws"), home: join(dir, "home") });
const write = (path: string, content: string) => ({ tool: "write", input: { path, content } });

describe("memoryCapDenial", () => {
  test("a write that fits passes to approval untouched", () => {
    expect(memoryCapDenial(write(paths.memory, "x".repeat(100)), env())).toBeUndefined();
  });

  test("a write that would not fit is refused, naming the cap", () => {
    const r = memoryCapDenial(write(paths.memory, "x".repeat(101)), env())!;
    expect(r.allow).toBe(false);
    expect(r.allow === false && r.why).toContain("101 bytes");
    expect(r.allow === false && r.why).toContain("cap of 100");
    expect(r.allow === false && r.why).toContain("Condense");
  });

  test("each file has its own cap", () => {
    expect(memoryCapDenial(write(paths.user, "x".repeat(51)), env())).toBeDefined();
    expect(memoryCapDenial(write(paths.user, "x".repeat(50)), env())).toBeUndefined();
  });

  test("Chinese counts in bytes, not characters", () => {
    // 40 Chinese characters are 120 bytes: over a 100-byte cap.
    expect(memoryCapDenial(write(paths.memory, "记".repeat(40)), env())).toBeDefined();
  });

  test("anything that is not a write to a memory file is left alone", () => {
    expect(memoryCapDenial(write(join(dir, "notes.md"), "x".repeat(10_000)), env())).toBeUndefined();
    expect(memoryCapDenial({ tool: "edit", input: { path: join(dir, "notes.md"), old: "a", new: "b" } }, env())).toBeUndefined();
    expect(memoryCapDenial({ tool: "edit", input: { path: join(dir, "notes.md"), edits: [{ oldText: "a", newText: "x".repeat(10_000) }] } }, env())).toBeUndefined();
    expect(memoryCapDenial({ tool: "bash", input: { command: `echo big > ${paths.memory}` } }, env())).toBeUndefined();
    expect(memoryCapDenial(write(paths.memory, ""), env())).toBeUndefined();
  });

  test("unmeasurable edit or write on a memory file fails closed", () => {
    writeFileSync(paths.memory, "a".repeat(10));
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, old: "a", new: "b" } }, env())?.allow).toBe(false);
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: [] } }, env())?.allow).toBe(false);
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: "not-json" } }, env())?.allow).toBe(false);
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: [{ oldText: "a", newText: 123 }] } }, env())?.allow).toBe(false);
    expect(memoryCapDenial({ tool: "write", input: { path: paths.memory, content: 123 } }, env())?.allow).toBe(false);
    expect(memoryCapDenial({ tool: "write", input: { path: paths.memory } }, env())?.allow).toBe(false);
  });

  test("accepts JSON-string edits, single-object edits, and edits combined with oldText/newText", () => {
    writeFileSync(paths.memory, "a".repeat(90));
    // JSON-string array
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: JSON.stringify([{ oldText: "aaaaa", newText: "b".repeat(15) }]) } }, env())).toBeUndefined();
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: JSON.stringify([{ oldText: "aaaaa", newText: "b".repeat(16) }]) } }, env())?.allow).toBe(false);
    // JSON-string single object
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: JSON.stringify({ oldText: "aaaaa", newText: "b".repeat(16) }) } }, env())?.allow).toBe(false);
    // Single-object edits
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: { oldText: "aaaaa", newText: "b".repeat(16) } } }, env())?.allow).toBe(false);
    // edits + oldText/newText combined
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: [{ oldText: "a", newText: "b".repeat(6) }], oldText: "a", newText: "c".repeat(7) } }, env())?.allow).toBe(false);
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: [{ oldText: "a", newText: "b".repeat(6) }], oldText: "a", newText: "c".repeat(6) } }, env())).toBeUndefined();
  });

  test("a write through a relative, ~ or symlinked spelling of the memory file is still capped", () => {
    const big = "x".repeat(101);
    const ws = join(dir, "ws");
    const home = join(dir, "home");
    mkdirSync(ws, { recursive: true });
    mkdirSync(home, { recursive: true });
    // relative: the memory files live under dir, so from ws it is ../MEMORY.md
    expect(memoryCapDenial(write("../MEMORY.md", big), env())).toBeDefined();
    expect(memoryCapDenial(write(`@${paths.memory}`, big), env())).toBeDefined();
    expect(memoryCapDenial(write(join(dir, "sub", "..", "MEMORY.md"), big), env())).toBeDefined();
    // ~ spelling: home contains the file
    const homeEnv = { ...env(), paths: memoryPaths(home) };
    expect(memoryCapDenial(write("~/MEMORY.md", big), homeEnv)).toBeDefined();
    // a symlink to the memory file
    writeFileSync(paths.memory, "");
    symlinkSync(paths.memory, join(ws, "link.md"));
    expect(memoryCapDenial(write("link.md", big), env())).toBeDefined();
    expect(memoryCapDenial(write("link.md", "ok"), env())).toBeUndefined();
  });

  test("an edit is checked by applying it to the file's current size", () => {
    writeFileSync(paths.memory, "a".repeat(90));
    const edit = (oldText: string, newText: string, path = paths.memory) => ({ tool: "edit", input: { path, edits: [{ oldText, newText }] } });
    expect(memoryCapDenial(edit("aaaaa", "b".repeat(15)), env())).toBeUndefined(); // 90 - 5 + 15 = 100
    const r = memoryCapDenial(edit("aaaaa", "b".repeat(16)), env())!; // 101
    expect(r.allow).toBe(false);
    expect(r.allow === false && r.why).toContain("101 bytes");
    // several edits add up; a shrinking edit passes
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, edits: [{ oldText: "a", newText: "bbbbbbbb" }, { oldText: "aa", newText: "cccccccc" }] } }, env())).toBeDefined();
    expect(memoryCapDenial(edit("a".repeat(50), "b"), env())).toBeUndefined();
    // the single-edit form pi also accepts, and an edit through a relative spelling
    expect(memoryCapDenial({ tool: "edit", input: { path: paths.memory, oldText: "a", newText: "b".repeat(20) } }, env())).toBeDefined();
    expect(memoryCapDenial(edit("aaaaa", "b".repeat(16), "../MEMORY.md"), { ...env(), workspace: join(dir, "ws") })).toBeDefined();
  });
});

describe("validateNote and noteDenial", () => {
  const validNote = "---\nkeywords: [nas, 2080Ti]\n---\n# NAS\n(2026-11-02) 22G VRAM\n";

  test("validateNote checks slug, byte cap, frontmatter, and keywords in order", () => {
    expect(validateNote("nas", validNote, 2048)).toBeUndefined();
    expect(validateNote("../x", validNote, 2048)).toBeDefined();

    const oversized = `---\nkeywords: [nas]\n---\n${"x".repeat(3000)}`;
    const whySize = validateNote("nas", oversized, 2048)!;
    expect(whySize).toContain("30");
    expect(whySize).toContain("2048");

    expect(validateNote("nas", "---\nkeywords: [nas]\n# unclosed", 2048)).toContain("frontmatter is not closed");
    expect(validateNote("nas", "# Just a heading\nno keywords", 2048)).toBe("a note needs keywords in its frontmatter");
    expect(validateNote("nas", "---\nkeywords: []\n---\nbody", 2048)).toBe("a note needs keywords in its frontmatter");
  });

  test("noteDenial allows valid write, denies subdir, denies keyword removal edit, ignores outside paths", () => {
    const notesDir = join(dir, "memory");
    mkdirSync(notesDir, { recursive: true });
    const nenv = () => ({ ...env(), notesDir, noteBytes: 2048 });

    expect(noteDenial(write(join(notesDir, "nas.md"), validNote), nenv())).toBeUndefined();

    const sub = noteDenial(write(join(notesDir, "sub", "x.md"), validNote), nenv())!;
    expect(sub.allow).toBe(false);
    expect(sub.allow === false && sub.why).toContain(`notes live directly in ${notesDir}`);

    writeFileSync(join(notesDir, "nas.md"), validNote);
    const badEdit = noteDenial(
      { tool: "edit", input: { path: join(notesDir, "nas.md"), oldText: "keywords: [nas, 2080Ti]\n", newText: "" } },
      nenv(),
    )!;
    expect(badEdit.allow).toBe(false);
    expect(badEdit.allow === false && badEdit.why).toBe("a note needs keywords in its frontmatter");

    expect(noteDenial(write(join(dir, "ws", "other.md"), "# no keywords"), nenv())).toBeUndefined();
  });

  test("emptying a note is allowed: it is how a merged or retired note is deleted", () => {
    const notesDir = join(dir, "memory");
    mkdirSync(notesDir, { recursive: true });
    const nenv = () => ({ ...env(), notesDir, noteBytes: 2048 });
    expect(validateNote("nas", "", 2048)).toBeUndefined();
    expect(validateNote("nas", "  \n\n", 2048)).toBeUndefined();
    expect(noteDenial(write(join(notesDir, "nas.md"), ""), nenv())).toBeUndefined();
    writeFileSync(join(notesDir, "nas.md"), validNote);
    expect(noteDenial({ tool: "edit", input: { path: join(notesDir, "nas.md"), oldText: validNote, newText: "" } }, nenv())).toBeUndefined();
  });
});
