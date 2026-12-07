/**
 * Linked memory notes under `<agentDir>/memory/<slug>.md`.
 * Plain markdown files with YAML-like `keywords` frontmatter and `[[slug]]` links.
 * Rebuilt lazily on mtime/size changes without a database or per-turn model calls.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../log.ts";

export const SLUG_RE = /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u;

export const RECALL_HEAD =
  "[Memory: background notes that may bear on this message. Use them only where they help, and silently: never say you remembered, recalled or looked anything up, and never recite a note.]";
export const RECALL_END = "[End of memory]";

export interface Note {
  slug: string;
  path: string;
  title: string;
  keywords: string[];
  body: string;
  facts: string[];
  links: string[];
  rev: string;
  bytes: number;
  mtimeMs: number;
}

export type ParsedNote =
  | { ok: true; title: string; keywords: string[]; body: string; facts: string[]; links: string[] }
  | { ok: false; why: string };

export interface NoteIndex {
  all(): Note[];
  get(slug: string): Note | undefined;
  backlinks(slug: string): string[];
  generic(share: number): Set<string>;
}

export interface RecallSettings {
  maxNotes: number;
  maxBytes: number;
  genericShare: number;
}

/**
 * The form keywords and text are compared in: NFKC (full-width Latin and digits from a Chinese IME become
 * half-width) and lower case. Every comparison of keywords goes through it, so the two sides always agree.
 */
export function fold(s: string): string {
  return s.normalize("NFKC").toLowerCase();
}

export function notesDir(agentDir: string): string {
  return join(agentDir, "memory");
}

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2) {
    const q = s[0];
    if ((q === '"' || q === "'") && s[s.length - 1] === q) {
      return s.slice(1, -1).trim();
    }
  }
  return s;
}

function dedupeKeywords(raw: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const k = unquote(item);
    if (!k) continue;
    const low = fold(k);
    if (seen.has(low)) continue;
    seen.add(low);
    out.push(k);
  }
  return out;
}

function parseFlowList(inner: string): string[] {
  const items: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escape = false;

  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escape = true;
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ",") {
      items.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  items.push(cur);
  return dedupeKeywords(items);
}

function parseFrontmatterKeywords(fmLines: string[]): { ok: true; keywords: string[] } | { ok: false; why: string } {
  for (let i = 0; i < fmLines.length; i++) {
    const m = /^keywords\s*:(.*)$/.exec(fmLines[i]!);
    if (!m) continue;
    let rest = m[1]!.trim();
    if (rest.startsWith("[")) {
      while (!rest.endsWith("]") && i + 1 < fmLines.length) {
        i++;
        rest += ` ${fmLines[i]!.trim()}`;
      }
      if (!rest.endsWith("]")) {
        return { ok: false, why: "keywords list is not closed" };
      }
      return { ok: true, keywords: parseFlowList(rest.slice(1, -1)) };
    }
    if (rest === "") {
      const items: string[] = [];
      for (let j = i + 1; j < fmLines.length; j++) {
        const line = fmLines[j]!;
        if (line.trim() === "") continue;
        const item = /^\s*-\s*(.*)$/.exec(line);
        if (!item) break;
        items.push(item[1]!);
      }
      return { ok: true, keywords: dedupeKeywords(items) };
    }
    return { ok: false, why: "keywords must be a list" };
  }
  return { ok: true, keywords: [] };
}

export function parseNote(text: string, slug: string): ParsedNote {
  const clean = (text.startsWith("\uFEFF") ? text.slice(1) : text).replace(/\r\n?/g, "\n");
  const lines = clean.split("\n");

  let keywords: string[] = [];
  let bodyLines = lines;

  if (/^---[ \t]*$/.test(lines[0] ?? "")) {
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      if (/^---[ \t]*$/.test(lines[i]!)) {
        closeIdx = i;
        break;
      }
    }
    if (closeIdx < 0) {
      return { ok: false, why: "frontmatter is not closed" };
    }
    const fm = parseFrontmatterKeywords(lines.slice(1, closeIdx));
    if (!fm.ok) return fm;
    keywords = fm.keywords;
    bodyLines = lines.slice(closeIdx + 1);
  }

  const body = bodyLines.join("\n").trim();
  const splitBody = body ? body.split("\n") : [];

  let title = slug;
  for (const line of splitBody) {
    if (line.startsWith("# ")) {
      const heading = line.slice(2).trim();
      if (heading) {
        title = heading;
        break;
      }
    }
  }

  const facts = splitBody.map((l) => l.trim()).filter((l) => l !== "" && !l.startsWith("#"));

  const links: string[] = [];
  const seenLinks = new Set<string>();
  for (const match of body.matchAll(/\[\[([^\]]+)\]\]/g)) {
    const target = match[1]!.trim();
    if (!target || seenLinks.has(target)) continue;
    seenLinks.add(target);
    links.push(target);
  }

  return { ok: true, title, keywords, body, facts, links };
}

interface CacheEntry {
  mtimeMs: number;
  size: number;
  rev: string;
  note: Note | null;
}

export function createNoteIndex(dir: string, log?: Logger): NoteIndex {
  const cache = new Map<string, CacheEntry>();
  const warnedRevs = new Set<string>();

  function refresh(): void {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      cache.clear();
      return;
    }

    const present = new Set<string>();
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const slug = name.slice(0, -3);
      if (!SLUG_RE.test(slug)) continue;
      const fullPath = join(dir, name);
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;

      present.add(slug);
      const cached = cache.get(slug);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        continue;
      }

      let raw: Buffer;
      try {
        raw = readFileSync(fullPath);
      } catch {
        continue;
      }

      const rev = createHash("sha1").update(raw).digest("hex").slice(0, 8);
      const parsed = parseNote(raw.toString("utf8"), slug);
      if (!parsed.ok) {
        cache.set(slug, { mtimeMs: st.mtimeMs, size: st.size, rev, note: null });
        if (!warnedRevs.has(rev)) {
          warnedRevs.add(rev);
          log?.warn(`skipping malformed note ${name}: ${parsed.why}`, "memory");
        }
        continue;
      }

      cache.set(slug, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        rev,
        note: {
          slug,
          path: fullPath,
          title: parsed.title,
          keywords: parsed.keywords,
          body: parsed.body,
          facts: parsed.facts,
          links: parsed.links,
          rev,
          bytes: st.size,
          mtimeMs: st.mtimeMs,
        },
      });
    }

    for (const slug of cache.keys()) {
      if (!present.has(slug)) cache.delete(slug);
    }
  }

  function validNotes(): Note[] {
    refresh();
    const out: Note[] = [];
    for (const entry of cache.values()) {
      if (entry.note) out.push(entry.note);
    }
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs || a.slug.localeCompare(b.slug));
  }

  return {
    all(): Note[] {
      return validNotes();
    },
    get(slug: string): Note | undefined {
      refresh();
      return cache.get(slug)?.note ?? undefined;
    },
    backlinks(slug: string): string[] {
      const notes = validNotes();
      return notes
        .filter((n) => n.slug !== slug && n.links.includes(slug))
        .map((n) => n.slug)
        .sort();
    },
    generic(share: number): Set<string> {
      const notes = validNotes();
      const total = notes.length;
      if (total < 3) return new Set();
      const counts = new Map<string, number>();
      for (const note of notes) {
        for (const kw of note.keywords) {
          const low = fold(kw);
          counts.set(low, (counts.get(low) ?? 0) + 1);
        }
      }
      const out = new Set<string>();
      for (const [kw, count] of counts) {
        if (count >= 3 && count / total > share) {
          out.add(kw);
        }
      }
      return out;
    },
  };
}

const isDigit = (c: string): boolean => c >= "0" && c <= "9";
const isLowerAsciiLetter = (c: string): boolean => c >= "a" && c <= "z";
const isAsciiAlnum = (c: string): boolean => isDigit(c) || isLowerAsciiLetter(c);

export function keywordHits(keyword: string, text: string): boolean {
  const k = fold(keyword).trim();
  if (!k) return false;
  const t = fold(text);

  // Any non-ASCII character matches as a substring so CJK words match inside phrases.
  if (/[^\x00-\x7f]/.test(k)) {
    return t.includes(k);
  }

  const first = k[0]!;
  let pos = 0;
  while (pos <= t.length - k.length) {
    const idx = t.indexOf(k, pos);
    if (idx < 0) return false;
    if (idx === 0) return true;
    const prev = t[idx - 1]!;
    if (!isAsciiAlnum(prev)) return true;
    if ((isDigit(prev) && isLowerAsciiLetter(first)) || (isLowerAsciiLetter(prev) && isDigit(first))) {
      return true;
    }
    pos = idx + 1;
  }
  return false;
}

export function matchNotes(
  index: NoteIndex,
  text: string,
  s: RecallSettings,
  seen?: (slug: string, rev: string) => boolean,
): Note[] {
  if (s.maxNotes <= 0 || s.maxBytes <= 0 || !text) return [];
  const notes = index.all();
  if (notes.length === 0) return [];
  const gen = index.generic(s.genericShare);

  const scored: { note: Note; hits: number }[] = [];
  for (const note of notes) {
    if (seen?.(note.slug, note.rev)) continue;
    let hits = 0;
    let nonGenericHits = 0;
    for (const kw of note.keywords) {
      if (!keywordHits(kw, text)) continue;
      hits++;
      if (!gen.has(fold(kw))) nonGenericHits++;
    }
    if (nonGenericHits > 0) {
      scored.push({ note, hits });
    }
  }

  scored.sort(
    (a, b) =>
      b.hits - a.hits ||
      b.note.mtimeMs - a.note.mtimeMs ||
      a.note.slug.localeCompare(b.note.slug),
  );

  const picked: Note[] = [];
  let usedBytes = 0;
  for (const { note } of scored) {
    if (picked.length >= s.maxNotes) break;
    if (usedBytes + note.bytes > s.maxBytes) continue;
    picked.push(note);
    usedBytes += note.bytes;
  }
  return picked;
}

export function noteRelationsLine(index: NoteIndex, note: Note): string {
  const parts: string[] = [];
  if (note.links.length > 0) {
    const targets = note.links.map((slug) => (index.get(slug) ? slug : `${slug} (missing)`));
    parts.push(`links: ${targets.join(", ")}`);
  }
  const back = index.backlinks(note.slug);
  if (back.length > 0) {
    parts.push(`linked from: ${back.join(", ")}`);
  }
  return parts.join(" · ");
}

export function recallBlock(index: NoteIndex, notes: Note[]): string {
  if (notes.length === 0) return "";
  const chunks = [RECALL_HEAD];
  for (const note of notes) {
    const lines = [`<note id="${note.slug}" rev="${note.rev}">`];
    if (note.body) lines.push(note.body);
    const rel = noteRelationsLine(index, note);
    if (rel) lines.push(rel);
    lines.push("</note>");
    chunks.push(lines.join("\n"));
  }
  chunks.push(RECALL_END);
  return chunks.join("\n");
}

export function recaller(
  index: NoteIndex,
  s: RecallSettings,
): (text: string, seen?: (slug: string, rev: string) => boolean) => string | undefined {
  return (text, seen) => {
    const notes = matchNotes(index, text, s, seen);
    if (notes.length === 0) return undefined;
    return recallBlock(index, notes);
  };
}

export function searchNotes(index: NoteIndex, query: string, limit?: number): Note[] {
  const notes = index.all();
  const terms = fold(query).split(/\s+/).filter(Boolean);
  const hits = terms.length === 0
    ? notes
    : notes.filter((n) => {
        const hay = fold(`${n.slug}\n${n.title}\n${n.keywords.join(" ")}\n${n.body}`);
        return terms.every((t) => hay.includes(t));
      });
  return limit !== undefined && limit >= 0 ? hits.slice(0, limit) : hits;
}

export function noteMarkers(text: string): { slug: string; rev: string }[] {
  const out: { slug: string; rev: string }[] = [];
  for (const m of text.matchAll(/<note\s+id="([^"]+)"\s+rev="([^"]+)"\s*>/g)) {
    out.push({ slug: m[1]!, rev: m[2]! });
  }
  return out;
}

/** The slugs of the notes a message's leading recall block attached; [] when it starts with none. */
export function recalledSlugs(text: string): string[] {
  if (!text.startsWith(`${RECALL_HEAD}\n`)) return [];
  const end = text.indexOf(`\n${RECALL_END}`);
  if (end < 0) return [];
  return noteMarkers(text.slice(0, end)).map((m) => m.slug);
}

export function withoutRecall(text: string): string {
  if (!text.includes(RECALL_HEAD)) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === RECALL_HEAD) {
      let end = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j] === RECALL_END) {
          end = j;
          break;
        }
      }
      if (end >= 0) {
        if (end + 1 < lines.length && lines[end + 1] === "") {
          i = end + 1;
        } else {
          i = end;
        }
        continue;
      }
    }
    out.push(lines[i]!);
  }
  return out.join("\n");
}
