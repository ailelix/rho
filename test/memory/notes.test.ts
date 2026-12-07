import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Logger } from "../../src/log.ts";
import {
  createNoteIndex,
  keywordHits,
  matchNotes,
  noteMarkers,
  notesDir,
  parseNote,
  recallBlock,
  recalledSlugs,
  recaller,
  RECALL_END,
  RECALL_HEAD,
  SLUG_RE,
  withoutRecall,
  type RecallSettings,
} from "../../src/memory/notes.ts";

const dirs: string[] = [];
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rho-notes-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const DEFAULTS: RecallSettings = { maxNotes: 5, maxBytes: 4000, genericShare: 0.1 };

function stubLogger(): { log: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const log: Logger = {
    debug: () => {},
    info: () => {},
    warn: (m) => warnings.push(m),
    error: () => {},
    setLevel: () => {},
  };
  return { log, warnings };
}

describe("notesDir and SLUG_RE", () => {
  test("notesDir joins agentDir and memory", () => {
    expect(notesDir("/tmp/agent")).toBe("/tmp/agent/memory");
  });

  test("SLUG_RE accepts valid slugs and rejects paths/dots", () => {
    expect(SLUG_RE.test("nas")).toBe(true);
    expect(SLUG_RE.test("my-nas_2")).toBe(true);
    expect(SLUG_RE.test("工作流")).toBe(true);
    expect(SLUG_RE.test("../x")).toBe(false);
    expect(SLUG_RE.test("a.md")).toBe(false);
    expect(SLUG_RE.test("-bad")).toBe(false);
  });
});

describe("parseNote", () => {
  test("parseNote reads flow and block keyword lists", () => {
    const flow = parseNote('---\nkeywords: [NAS, 显存, "c d", nas]\n---\n# NAS\n(2026-11-02) spec\n', "nas");
    expect(flow.ok).toBe(true);
    if (flow.ok) {
      expect(flow.keywords).toEqual(["NAS", "显存", "c d"]);
      expect(flow.title).toBe("NAS");
      expect(flow.facts).toEqual(["(2026-11-02) spec"]);
    }

    const block = parseNote("---\nkeywords:\n  - a\n  - b\n  - A\n---\nbody line\n", "x");
    expect(block.ok).toBe(true);
    if (block.ok) {
      expect(block.keywords).toEqual(["a", "b"]);
      expect(block.title).toBe("x");
      expect(block.facts).toEqual(["body line"]);
    }

    const empty = parseNote('---\nkeywords: [" ", ""]\n---\n# Empty\n', "e");
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.keywords).toEqual([]);
  });

  test("parseNote handles CRLF and BOM", () => {
    const raw = "\uFEFF---\r\nkeywords: [a]\r\n---\r\n# T\r\n(2026-11-02) x\r\n";
    const parsed = parseNote(raw, "t");
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.keywords).toEqual(["a"]);
      expect(parsed.title).toBe("T");
      expect(parsed.facts).toEqual(["(2026-11-02) x"]);
    }
  });

  test("parseNote rejects unclosed frontmatter", () => {
    const parsed = parseNote("---\nkeywords: [a]\n# T\n", "bad");
    expect(parsed).toEqual({ ok: false, why: "frontmatter is not closed" });
  });
});

describe("keywordHits", () => {
  test("keywordHits ASCII token start", () => {
    expect(keywordHits("RAM", "a program")).toBe(false);
    expect(keywordHits("AI", "my email")).toBe(false);
    expect(keywordHits("22G", "挑一下22GVRAM左右")).toBe(true);
    expect(keywordHits("LLM", "开源LLM")).toBe(true);
    expect(keywordHits("ram", "32G RAM")).toBe(true);
    expect(keywordHits("c++", "learn c++ now")).toBe(true);
    expect(keywordHits(".*", "regex .* literal")).toBe(true);
    expect(keywordHits(".*", "anything")).toBe(false);
  });

  test("keywordHits CJK substring", () => {
    expect(keywordHits("显存", "大显存的卡")).toBe(true);
    expect(keywordHits("自部署", "适合自部署的模型")).toBe(true);
  });

  test("keywordHits folds full-width forms (NFKC) and case on both sides", () => {
    // A Chinese IME can type full-width Latin and digits; they must match half-width keywords and back.
    expect(keywordHits("22G", "挑一下２２ＧVRAM")).toBe(true);
    expect(keywordHits("RAM", "３２Ｇ ＲＡＭ")).toBe(true);
    expect(keywordHits("ＮＡＳ", "my nas box")).toBe(true);
    expect(keywordHits("RAM", "ａ ｐｒｏｇｒａｍ")).toBe(false);
  });
});

describe("recalledSlugs", () => {
  test("reads the slugs of a leading recall block only", () => {
    const block = `${RECALL_HEAD}\n<note id="nas" rev="11111111">\nx\n</note>\n<note id="homelab" rev="22222222">\ny\n</note>\n${RECALL_END}`;
    expect(recalledSlugs(`${block}\n\nhello`)).toEqual(["nas", "homelab"]);
    expect(recalledSlugs("hello")).toEqual([]);
    expect(recalledSlugs(`I pasted <note id="fake" rev="33333333"> myself`)).toEqual([]);
  });
});

describe("NoteIndex and matching", () => {
  test("NAS example recalls", () => {
    const dir = makeDir();
    writeFileSync(
      join(dir, "nas.md"),
      "---\nkeywords: [NAS, 服务器, 显卡, GPU, 2080Ti, 显存, VRAM, 22G, 内存, RAM, 本地模型, 自部署, LLM]\n---\n# NAS\n(2026-11-02) Arch Linux, RTX 2080Ti modded to 22G, 32G RAM, Ryzen 5800X.\n",
    );
    for (let i = 0; i < 9; i++) {
      writeFileSync(join(dir, `other-${i}.md`), `---\nkeywords: [topic-${i}]\n---\n# Other ${i}\nfact ${i}\n`);
    }
    const index = createNoteIndex(dir);
    const hits = matchNotes(index, "帮我挑一下22GVRAM左右适合自部署的开源LLM", DEFAULTS);
    expect(hits.map((n) => n.slug)).toEqual(["nas"]);
  });

  test("generic keyword alone recalls nothing", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "gpu.md"), "---\nkeywords: [模型, 2080Ti]\n---\n# GPU\n2080Ti 22G\n");
    for (let i = 0; i < 9; i++) {
      writeFileSync(join(dir, `m-${i}.md`), `---\nkeywords: [模型, kw-${i}]\n---\n# M ${i}\nfact\n`);
    }
    const index = createNoteIndex(dir);
    expect(matchNotes(index, "推荐个模型", DEFAULTS)).toEqual([]);
    expect(matchNotes(index, "2080Ti 跑模型", DEFAULTS).map((n) => n.slug)).toEqual(["gpu"]);
  });

  test("generic needs at least 3 notes", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.md"), "---\nkeywords: [x]\n---\n# A\nfact\n");
    writeFileSync(join(dir, "b.md"), "---\nkeywords: [x]\n---\n# B\nfact\n");
    const index = createNoteIndex(dir);
    expect(index.generic(0.1).has("x")).toBe(false);
  });

  test("budget caps notes and bytes", () => {
    const dir = makeDir();
    const pad = "a".repeat(460);
    for (let i = 0; i < 20; i++) {
      const content = `---\nkeywords: [needle]\n---\n# N${i}\n${pad}\n`;
      // Make each note roughly 500 bytes
      writeFileSync(join(dir, `n-${i}.md`), content.slice(0, 500));
    }
    const index = createNoteIndex(dir);
    expect(matchNotes(index, "needle", { maxNotes: 5, maxBytes: 4000, genericShare: 1 }).length).toBe(5);
    expect(matchNotes(index, "needle", { maxNotes: 20, maxBytes: 1200, genericShare: 1 }).length).toBe(2);
  });

  test("handles a huge 50KB owner message within budget", () => {
    const dir = makeDir();
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(dir, `k-${i}.md`), `---\nkeywords: [kw${i}]\n---\n# K${i}\nfact ${i}\n`);
    }
    const index = createNoteIndex(dir);
    const huge = `${"log line without hits\n".repeat(2500)} kw0 kw1 kw2 kw3 kw4 kw5 kw6`;
    const hits = matchNotes(index, huge, DEFAULTS);
    expect(hits.length).toBe(5);
  });

  test("seen notes are skipped until rev changes", () => {
    const dir = makeDir();
    const file = join(dir, "nas.md");
    writeFileSync(file, "---\nkeywords: [nas]\n---\n# NAS\nfact 1\n");
    const index = createNoteIndex(dir);
    const nasRev = index.get("nas")!.rev;
    const seen = (slug: string, rev: string) => slug === "nas" && rev === nasRev;
    expect(matchNotes(index, "nas", DEFAULTS, seen)).toEqual([]);

    writeFileSync(file, "---\nkeywords: [nas]\n---\n# NAS\nfact 1 updated\n");
    const hits = matchNotes(index, "nas", DEFAULTS, seen);
    expect(hits.map((n) => n.slug)).toEqual(["nas"]);
    expect(hits[0]!.rev).not.toBe(nasRev);
  });

  test("malformed note is skipped with one warning per rev", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "good.md"), "---\nkeywords: [good]\n---\n# Good\nok\n");
    writeFileSync(join(dir, "bad.md"), "---\nkeywords: [bad]\nunclosed\n");
    const { log, warnings } = stubLogger();
    const index = createNoteIndex(dir, log);
    expect(index.all().map((n) => n.slug)).toEqual(["good"]);
    expect(index.all().map((n) => n.slug)).toEqual(["good"]);
    expect(warnings.length).toBe(1);
  });

  test("links and backlinks handle mutual and missing targets", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.md"), "---\nkeywords: [alpha]\n---\n# A\nsee [[b]] and [[ghost]] and [[b]]\n");
    writeFileSync(join(dir, "b.md"), "---\nkeywords: [beta]\n---\n# B\nback to [[a]]\n");
    const index = createNoteIndex(dir);
    expect(index.backlinks("a")).toEqual(["b"]);
    expect(index.backlinks("b")).toEqual(["a"]);
    const block = recallBlock(index, [index.get("a")!]);
    expect(block).toContain("links: b, ghost (missing) · linked from: b");
  });

  test("recall block round trip and withoutRecall", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "nas.md"), "---\nkeywords: [nas]\n---\n# NAS\n(2026-11-02) 22G VRAM\n");
    const index = createNoteIndex(dir);
    const nas = index.get("nas")!;
    const block = recallBlock(index, [nas]);
    expect(block.startsWith(RECALL_HEAD)).toBe(true);
    expect(block.endsWith(RECALL_END)).toBe(true);
    expect(noteMarkers(block)).toEqual([{ slug: "nas", rev: nas.rev }]);
    expect(withoutRecall(`${block}\n\nhello`)).toBe("hello");
    expect(withoutRecall("plain")).toBe("plain");
  });

  test("recaller returns undefined when nothing matches", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "nas.md"), "---\nkeywords: [nas]\n---\n# NAS\nspec\n");
    const index = createNoteIndex(dir);
    const fn = recaller(index, DEFAULTS);
    expect(fn("nothing here")).toBeUndefined();
    expect(fn("nas")).toContain('<note id="nas"');
  });
});

describe("generic keywords fold forms", () => {
  test("full-width and half-width spellings count as one keyword", () => {
    const dir = makeDir();
    for (let i = 0; i < 6; i++) writeFileSync(join(dir, `n${i}.md`), `---\nkeywords: [x${i}]\n---\nfact ${i}\n`);
    writeFileSync(join(dir, "a.md"), "---\nkeywords: [GPU]\n---\nfact a\n");
    writeFileSync(join(dir, "b.md"), "---\nkeywords: [ｇｐｕ]\n---\nfact b\n");
    writeFileSync(join(dir, "c.md"), "---\nkeywords: [gpu]\n---\nfact c\n");
    expect(createNoteIndex(dir).generic(0.1).has("gpu")).toBe(true);
  });
});
