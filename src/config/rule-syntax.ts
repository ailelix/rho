import { posix } from "node:path";
import { fileURLToPath } from "node:url";
import { ConfigError } from "./error.ts";

export interface Rule { source: string; tool: string; arg?: string }
export interface RuleSet { allow: Rule[]; ask: Rule[]; deny: Rule[] }

const ARG_TOOLS = new Set(["bash", "read", "write", "edit", "ls", "grep", "find"]);
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Normalizes a rule path the way resolveToolPath does (Unicode spaces, `@`, `file://`, `.` and `..`). */
function normalizeRulePath(raw: string): string | undefined {
  let p = raw.trim().replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (/^file:\/\//.test(p)) {
    try { p = fileURLToPath(p); } catch { return undefined; }
  }
  if (p === "~") return "~";
  if (p.startsWith("~/")) {
    const rest = posix.normalize(p.slice(2));
    return rest === "." ? "~" : `~/${rest}`;
  }
  return posix.normalize(p);
}

export function parseRule(s: string): Rule {
  const m = /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(s.trim());
  if (!m) throw new ConfigError(`${s}: expected Name or Name(argument)`);
  const tool = m[1]!.toLowerCase();
  if (m[2] === undefined) return { source: s, tool };
  if (!ARG_TOOLS.has(tool)) throw new ConfigError(`${s}: only Bash, Read, Write, Edit, Ls, Grep and Find take an argument`);
  if (m[2] === "") throw new ConfigError(`${s}: the argument is empty`);
  return { source: s, tool, arg: m[2] };
}

/**
 * Why a rule may not be a cron pre-grant, or undefined when it may. A pre-grant is a standing allow the owner
 * is not asked about again, so it must be a narrow rule: it parses, names one tool, and does not match every
 * command or every path.
 */
export function preGrantProblem(s: string): string | undefined {
  let rule: Rule;
  try {
    rule = parseRule(s);
  } catch (e) {
    return (e as Error).message;
  }
  if (rule.tool.includes("*")) return "a tool name with a wildcard would allow many tools";
  if (rule.tool === "bash") {
    if (rule.arg === undefined) return "a bare Bash rule would allow every shell command";
    if (/^[*?]/.test(rule.arg.trim())) return "a Bash pre-grant must start with the command it allows, not a wildcard";
  }
  if (rule.tool === "write" || rule.tool === "edit") {
    if (rule.arg === undefined) return `a bare ${rule.tool === "write" ? "Write" : "Edit"} rule would allow writing any file`;
    const norm = normalizeRulePath(rule.arg);
    if (norm === undefined) return "a Write or Edit pre-grant must name a valid path";
    if (/^(?:~(?:\/(?:\.\.\/)*)?|\/)?\/?\*+(?:\/\*+)*\/?$/.test(norm) || /^\*/.test(norm))
      return "a Write or Edit pre-grant must name a narrow path, not every file";
  }
  return undefined;
}
