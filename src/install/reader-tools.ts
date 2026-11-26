/** Staging-confined read, ls, grep and find tools for the install subagent. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { homedir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { constants, closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";

const OUTSIDE = "outside the staging directory";
const MAX_READ = 200_000;
const MAX_HITS = 200;

const result = (text: string, isError = false) => ({
  content: [{ type: "text" as const, text }],
  details: undefined,
  ...(isError ? { isError } : {}),
});

function insideExact(root: string, target: string): boolean {
  const a = resolve(root);
  const b = resolve(target);
  return b === a || b.startsWith(a === "/" ? "/" : `${a}${sep}`);
}

/**
 * Resolves `arg` against `stagingDir` lexically and by `realpathSync` so neither `..` nor any symlink
 * can escape `stagingDir`.
 */
function confine(stagingDir: string, arg: string): { path: string } | { error: string } {
  const root = realpathSync(stagingDir);
  const expanded = arg === "~" || arg.startsWith("~/") ? join(homedir(), arg.slice(1)) : arg;
  const lexical = resolve(root, expanded);
  if (!insideExact(root, lexical)) return { error: `${arg}: ${OUTSIDE}` };
  let real: string;
  try {
    real = realpathSync(lexical);
  } catch {
    return { error: `${arg}: no such file or directory` };
  }
  return insideExact(root, real) ? { path: real } : { error: `${arg}: ${OUTSIDE}` };
}

/** Every regular file under `dir`, skipping symlinks; capped. */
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

/** Reads at most MAX_READ bytes of a regular file without blocking on FIFOs. */
function readHead(path: string): { text: string; cut: boolean } {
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

/** Returns staging-confined `read`, `ls`, `grep`, and `find` tools. */
export function readerTools(stagingDir: string, maxSteps = MAX_STEPS): ToolDefinition[] {
  const rel = (p: string) => relative(realpathSync(stagingDir), p) || ".";
  const tools = [
    {
      name: "read", label: "Read staged file",
      description: "Read a file inside the staging directory.",
      parameters: Type.Object({ path: Type.String({ description: "Path inside the staging directory" }) }),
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
      name: "ls", label: "List staged directory",
      description: "List a directory inside the staging directory.",
      parameters: Type.Object({ path: Type.Optional(Type.String({ description: "Directory inside staging (default: root)" })) }),
      async execute(_id: string, args: { path?: string }) {
        const c = confine(stagingDir, args.path ?? ".");
        if ("error" in c) return result(c.error, true);
        return guard(() => readdirSync(c.path, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).sort().join("\n"));
      },
    },
    {
      name: "grep", label: "Search staged files",
      description: "Search files inside staging for literal text (not regex).",
      parameters: Type.Object({
        pattern: Type.String({ description: "Literal text to look for" }),
        ignoreCase: Type.Optional(Type.Boolean({ description: "Case-insensitive search (default false)" })),
        path: Type.Optional(Type.String({ description: "File or directory inside staging (default: root)" })),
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
            for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) {
              if (fold(lines[i]!).includes(needle)) hits.push(`${rel(f)}:${i + 1}:${lines[i]!.slice(0, 300)}`);
            }
          }
          return hits.join("\n") || "no matches";
        });
      },
    },
    {
      name: "find", label: "Find staged files",
      description: "Find files inside staging whose filename matches a glob (`*` and `?`, max 255 chars).",
      parameters: Type.Object({
        pattern: Type.String({ description: "Filename glob (`*` and `?` only, max 255 chars)" }),
        path: Type.Optional(Type.String({ description: "Directory inside staging (default: root)" })),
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
