/** Parsing and classifying an install source (plan 4, task 1). */
import { isAbsolute, relative, resolve, sep } from "node:path";

export type Source =
  | { kind: "git"; url: string; path?: string }
  | { kind: "url"; url: string }
  | { kind: "local"; path: string };

/** A skill's name becomes a directory under skills/, so it is one plain path segment. */
export function plainName(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(s) && s !== "." && s !== "..";
}

export const notPlainName = (name: string) => `The skill's name "${name}" is not a plain name (letters, digits, ".", "_", "-").`;

/** Whether `candidate` is `root` or lies under it, by path (symlinks are the caller's business). */
export function inside(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const NOT_A_SOURCE = "Not a source: <arg>. Give a git URL, an HTTPS URL of a SKILL.md, or a local path.";

/**
 * A git URL is `https://…` ending `.git` or carrying a `#<path>` fragment; GitHub's `/tree/<ref>/<path>`
 * form becomes the same. An HTTPS URL ending `SKILL.md` is a single-file source. Anything else that looks
 * like a URL but is neither is refused; a path that exists on disk is local.
 */
export function parseSource(arg: string, exists: (p: string) => boolean): Source | { error: string } {
  const fail = () => ({ error: NOT_A_SOURCE.replace("<arg>", arg) });
  const trimmed = arg.trim();
  if (trimmed === "") return fail();
  if (/^http:\/\//i.test(trimmed)) return { error: "Only https:// sources are fetched." };

  // A #<path> fragment or GitHub's /tree/<ref>/<path> narrows a git source to one skill.
  const hash = trimmed.indexOf("#");
  const tree = /^https:\/\/[^/]+\/[^/]+\/[^/]+\/tree\/([^/]+)\/(.+)$/.exec(trimmed);
  if (hash > 0) {
    const [url, path] = [trimmed.slice(0, hash), trimmed.slice(hash + 1)];
    if (/^https:\/\//.test(url) && path !== "") return { kind: "git", url, path };
    return fail();
  }
  if (tree) return { kind: "git", url: trimmed.slice(0, trimmed.indexOf("/tree/")), path: tree[2] };
  if (/^https:\/\/.+\.git$/.test(trimmed)) return { kind: "git", url: trimmed };
  if (/^https:\/\/.+\/SKILL\.md$/.test(trimmed)) return { kind: "url", url: trimmed };
  if (/^https:\/\//.test(trimmed)) return fail();
  if (exists(trimmed)) return { kind: "local", path: trimmed };
  return fail();
}

/** A SKILL.md's name: the frontmatter's `name:` line, else the file's basename minus `.md`. */
export function skillNameOf(markdown: string, fallback: string): string {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown);
  if (fm) {
    const name = /^name:\s*(.+)\s*$/m.exec(fm[1]!);
    if (name && name[1]!.trim() !== "") return name[1]!.trim();
  }
  return fallback.replace(/\.md$/i, "");
}
