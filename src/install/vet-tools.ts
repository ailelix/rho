/** The vetting subagent's whole tool set: read, ls, grep and find, each bound to the staging directory. */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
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

const guard = (fn: () => string) => {
  try { return result(fn()); } catch (e) { return result((e as Error).message, true); }
};

export function vetTools(stagingDir: string): ToolDefinition[] {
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
          if (!lstatSync(c.path).isFile()) throw new Error(`${args.path}: not a file`);
          const text = readFileSync(c.path, "utf8");
          return text.length > MAX_READ ? `${text.slice(0, MAX_READ)}\n[cut at ${MAX_READ} characters]` : text;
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
      description: "Search the files under a path in the staging directory for a regular expression.",
      parameters: Type.Object({
        pattern: Type.String({ description: "A regular expression" }),
        path: Type.Optional(Type.String({ description: "A file or directory inside the staging directory (default: its root)" })),
      }),
      async execute(_id: string, args: { pattern: string; path?: string }) {
        const c = confine(stagingDir, args.path ?? ".");
        if ("error" in c) return result(c.error, true);
        return guard(() => {
          const re = new RegExp(args.pattern);
          const files = lstatSync(c.path).isDirectory() ? walk(c.path) : [c.path];
          const hits: string[] = [];
          for (const f of files) {
            let lines: string[];
            try { lines = readFileSync(f, "utf8").split("\n"); } catch { continue; }
            for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) if (re.test(lines[i]!)) hits.push(`${rel(f)}:${i + 1}:${lines[i]!.slice(0, 300)}`);
          }
          return hits.join("\n") || "no matches";
        });
      },
    },
    {
      name: "find", label: "Find staged files",
      description: "Find files in the staging directory whose path matches a regular expression.",
      parameters: Type.Object({
        pattern: Type.String({ description: "A regular expression matched against each file's path" }),
        path: Type.Optional(Type.String({ description: "A directory inside the staging directory (default: its root)" })),
      }),
      async execute(_id: string, args: { pattern: string; path?: string }) {
        const c = confine(stagingDir, args.path ?? ".");
        if ("error" in c) return result(c.error, true);
        return guard(() => {
          const re = new RegExp(args.pattern);
          return walk(c.path).map(rel).filter((p) => re.test(p)).slice(0, MAX_HITS).join("\n") || "no matches";
        });
      },
    },
  ];
  return tools as unknown as ToolDefinition[];
}
