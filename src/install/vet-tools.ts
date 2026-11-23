/** The vetting subagent's whole tool set: read, ls, grep and find, each bound to the staging directory. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { homedir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { inside } from "./source.ts";

const OUTSIDE = "outside the staging directory";
const MAX_READ = 200_000;
const MAX_HITS = 200;

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

/**
 * The real path of `arg` (relative to staging, or absolute), or an error when it leaves the real staging directory.
 * Checked lexically and again by realpath, so neither a `..` nor a link made after staging gets out.
 */
function confine(stagingDir: string, arg: string): { path: string } | { error: string } {
  const root = realpathSync(stagingDir);
  const expanded = arg === "~" || arg.startsWith("~/") ? join(homedir(), arg.slice(1)) : arg;
  const lexical = resolve(root, expanded);
  if (!inside(root, lexical)) return { error: `${arg}: ${OUTSIDE}` };
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch {
    return { error: `${arg}: no such file or directory` };
  }
  return inside(root, real) ? { path: real } : { error: `${arg}: ${OUTSIDE}` };
}

/** Every file under dir, never following a link; capped. */
function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= MAX_HITS * 50) break;
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** At most MAX_READ bytes of a regular file, as text, and whether the file went on past that. Never loads the rest. */
function readHead(path: string): { text: string; cut: boolean } {
  // Non-blocking, so a FIFO is not waited on; fstat then refuses anything but a regular file.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("not a file");
    const buf = Buffer.alloc(MAX_READ + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.subarray(0, Math.min(n, MAX_READ)).toString("utf8"), cut: n > MAX_READ };
  } finally {
    closeSync(fd);
  }
}

const TOO_LARGE = "search too large; narrow the pattern or the path";
const MAX_PATTERN = 255;
const MAX_STEPS = 10_000_000;

/**
 * A glob of `*` (any run of characters) and `?` (one character) as a test on a name. Each step of the matcher
 * is counted against `budget`, shared by every name of one call, so no pattern or tree can hold the process
 * for long; no RegExp is ever built from the model's input.
 */
function globTest(glob: string, budget: { left: number }): (s: string) => boolean {
  return (s) => {
    let i = 0, g = 0, star = -1, mark = 0;
    while (i < s.length) {
      if (--budget.left < 0) throw new Error(TOO_LARGE);
      if (g < glob.length && (glob[g] === "?" || glob[g] === s[i])) { i++; g++; }
      else if (g < glob.length && glob[g] === "*") { star = g++; mark = i; }
      else if (star >= 0) { g = star + 1; i = ++mark; }
      else return false;
    }
    while (glob[g] === "*") { if (--budget.left < 0) throw new Error(TOO_LARGE); g++; }
    return g === glob.length;
  };
}

const guard = (fn: () => string) => {
  try { return result(fn()); } catch (e) { return result((e as Error).message, true); }
};

/** `maxSteps` is the find tool's matcher budget per call; only a test sets it. */
export function vetTools(stagingDir: string, maxSteps = MAX_STEPS): ToolDefinition[] {
  const rel = (p: string) => relative(realpathSync(stagingDir), p) || ".";
  const tools = [
    {
      name: "read", label: "Read a staged file",
      description: "Read a file in the staging directory.",
      parameters: Type.Object({ path: Type.String({ description: "A path inside the staging directory" }) }),
      async execute(_id: string, args: { path: string }) {
        const c = confine(stagingDir, args.path);
        if ("error" in c) return result(c.error, true);
        return guard(() => {
          const { text, cut } = readHead(c.path);
          return cut ? `${text}\n[cut at ${MAX_READ} bytes]` : text;
        });
      },
    },
    {
      name: "ls", label: "List a staged directory",
      description: "List a directory in the staging directory.",
      parameters: Type.Object({ path: Type.Optional(Type.String({ description: "A directory inside the staging directory (default: its root)" })) }),
      async execute(_id: string, args: { path?: string }) {
        const c = confine(stagingDir, args.path ?? ".");
        if ("error" in c) return result(c.error, true);
        return guard(() => readdirSync(c.path, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join("\n"));
      },
    },
    {
      name: "grep", label: "Search staged files",
      description: "Search the files under a path in the staging directory for a literal piece of text (not a regular expression).",
      parameters: Type.Object({
        pattern: Type.String({ description: "The text to look for, matched literally" }),
        ignoreCase: Type.Optional(Type.Boolean({ description: "Ignore upper and lower case (default false)" })),
        path: Type.Optional(Type.String({ description: "A file or directory inside the staging directory (default: its root)" })),
      }),
      async execute(_id: string, args: { pattern: string; ignoreCase?: boolean; path?: string }) {
        const c = confine(stagingDir, args.path ?? ".");
        if ("error" in c) return result(c.error, true);
        return guard(() => {
          const fold = (x: string) => (args.ignoreCase ? x.toLowerCase() : x);
          const needle = fold(args.pattern);
          const st = lstatSync(c.path);
          if (!st.isDirectory() && !st.isFile()) throw new Error(`${args.path}: not a file`);
          const files = st.isDirectory() ? walk(c.path) : [c.path];
          const hits: string[] = [];
          for (const f of files) {
            let lines: string[];
            try { lines = readHead(f).text.split("\n"); } catch { continue; }
            for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) if (fold(lines[i]!).includes(needle)) hits.push(`${rel(f)}:${i + 1}:${lines[i]!.slice(0, 300)}`);
          }
          return hits.join("\n") || "no matches";
        });
      },
    },
    {
      name: "find", label: "Find staged files",
      description: "Find files in the staging directory whose name (the last part of its path, as with `find -name`) matches a glob: `*` is any run of characters, `?` is one character, everything else is literal. The pattern is at most 255 characters.",
      parameters: Type.Object({
        pattern: Type.String({ description: "A glob (`*` and `?` only) matched against each file's name, at most 255 characters" }),
        path: Type.Optional(Type.String({ description: "A directory inside the staging directory (default: its root)" })),
      }),
      async execute(_id: string, args: { pattern: string; path?: string }) {
        const c = confine(stagingDir, args.path ?? ".");
        if ("error" in c) return result(c.error, true);
        return guard(() => {
          if (args.pattern.length > MAX_PATTERN) throw new Error(`The pattern is longer than ${MAX_PATTERN} characters.`);
          const match = globTest(args.pattern, { left: maxSteps });
          return walk(c.path).filter((f) => match(basename(f))).map(rel).slice(0, MAX_HITS).join("\n") || "no matches";
        });
      },
    },
  ];
  return tools as unknown as ToolDefinition[];
}
