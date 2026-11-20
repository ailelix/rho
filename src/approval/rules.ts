import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigError } from "../config/error.ts";
import { log, type Logger } from "../log.ts";
import { callPath, resolveToolPath, type PathEnv, type ToolCall } from "./call.ts";
import { normalizeCommand, stripWrappers } from "./shell.ts";

export interface Rule { source: string; tool: string; arg?: string }
export interface RuleSet { allow: Rule[]; ask: Rule[]; deny: Rule[] }

const ARG_TOOLS = new Set(["bash", "read", "write", "edit", "ls", "grep", "find"]);
const PATH_RULE_TOOLS = new Set(["read", "write", "edit", "ls", "grep", "find"]);

export function parseRule(s: string): Rule {
  const m = /^([^()\s]+)(?:\(([\s\S]*)\))?$/.exec(s.trim());
  if (!m) throw new ConfigError(`${s}: expected Name or Name(argument)`);
  const tool = m[1]!.toLowerCase();
  if (m[2] === undefined) return { source: s, tool };
  if (!ARG_TOOLS.has(tool)) throw new ConfigError(`${s}: only Bash, Read, Write, Edit, Ls, Grep and Find take an argument`);
  if (m[2] === "") throw new ConfigError(`${s}: the argument is empty`);
  return { source: s, tool, arg: m[2] };
}

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&");

/** `*` matches anything. */
function bashGlob(glob: string): RegExp {
  return new RegExp(`^${glob.split("*").map(escape).join("[\\s\\S]*")}$`);
}

// "**" matches across "/", "*" within one segment; "**" followed by "/" also matches no directory.
function pathGlob(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        if (glob[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else re += ".*";
      } else re += "[^/]*";
    } else re += escape(c);
  }
  return new RegExp(`^${re}$`, "s");
}

export function matchesTool(rule: Rule, tool: string): boolean {
  const names = rule.tool === "write" || rule.tool === "edit" ? ["write", "edit"] : [rule.tool];
  const t = tool.toLowerCase();
  return names.some((n) => (n.includes("*") ? new RegExp(`^${n.split("*").map(escape).join(".*")}$`).test(t) : n === t));
}

/** Bash rules only. A rule with an argument never matches a part inside a command substitution. */
export function matchesPart(rule: Rule, part: string, substitution: boolean): boolean {
  if (rule.tool !== "bash") return false;
  if (rule.arg === undefined) return true;
  if (substitution) return false;
  return bashGlob(rule.arg).test(stripWrappers(part));
}

/**
 * Bash deny and ask rules. They match a part even when it holds a substitution, and see through `sudo`,
 * `command`, `exec`, `builtin`, a leading backslash and an absolute binary path, so a rule means what the
 * owner wrote. Callers also offer the commands nested in substitutions and `sh -c` bodies as extra parts.
 */
export function matchesPartStrict(rule: Rule, part: string): boolean {
  if (rule.tool !== "bash") return false;
  if (rule.arg === undefined) return true;
  const re = bashGlob(rule.arg);
  return re.test(stripWrappers(part)) || re.test(normalizeCommand(part));
}

/** Non-Bash calls. */
export function matchesCall(rule: Rule, call: ToolCall, env: PathEnv): boolean {
  if (!matchesTool(rule, call.tool)) return false;
  if (rule.arg === undefined) return true;
  if (!PATH_RULE_TOOLS.has(rule.tool)) return false;
  const path = callPath(call, env);
  if (path === undefined) return false;
  return pathGlob(resolveToolPath(rule.arg, env)).test(path);
}

const HEADER = '# Approval rules saved by rho ("Always allow"). rho rewrites this file; put commented rules in config.toml.\n';
type Raw = { allow: string[]; ask: string[]; deny: string[] };

function parseFile(text: string): { raw: Raw; set: RuleSet } {
  let doc: Record<string, unknown>;
  try {
    doc = parseToml(text) as Record<string, unknown>;
  } catch (e) {
    throw new ConfigError(`rules.toml: ${(e as Error).message}`);
  }
  const raw: Raw = { allow: [], ask: [], deny: [] };
  const set: RuleSet = { allow: [], ask: [], deny: [] };
  for (const key of ["allow", "ask", "deny"] as const) {
    const v = doc[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ConfigError(`rules.toml: ${key} must be a list of strings`);
    raw[key] = v as string[];
    v.forEach((s: string, i) => {
      try {
        set[key].push(parseRule(s));
      } catch (e) {
        throw new ConfigError(`rules.toml: ${key}[${i}]: ${(e as Error).message}`);
      }
    });
  }
  return { raw, set };
}

export class RuleFile {
  private raw: Raw = { allow: [], ask: [], deny: [] };
  private set: RuleSet = { allow: [], ask: [], deny: [] };
  private mtime = -1;

  constructor(private path: string, private logger: Logger = log) {}

  private mtimeNow(): number {
    return existsSync(this.path) ? statSync(this.path).mtimeMs : -1;
  }

  private read(): void {
    const mtime = this.mtimeNow();
    if (mtime === -1) {
      this.raw = { allow: [], ask: [], deny: [] };
      this.set = { allow: [], ask: [], deny: [] };
    } else {
      const { raw, set } = parseFile(readFileSync(this.path, "utf8"));
      this.raw = raw;
      this.set = set;
    }
    this.mtime = mtime;
  }

  /** Startup: reads the file if it exists; throws ConfigError when it is bad. */
  load(): void {
    this.read();
  }

  /** Re-reads when the mtime changed; a bad edit keeps the last good set and logs a warning. */
  rules(): RuleSet {
    let now: number;
    try {
      now = this.mtimeNow();
    } catch (e) {
      this.logger.warn(`${this.path}: ${(e as Error).message}; keeping the last good rules`, "approval");
      return this.set;
    }
    if (now !== this.mtime) {
      try {
        this.read();
      } catch (e) {
        this.mtime = now; // warn once per edit
        this.logger.warn(`${(e as Error).message}; keeping the last good rules`, "approval");
      }
    }
    return this.set;
  }

  /** Adds new rules to allow (deduped); writes the whole file via temp file + rename. */
  append(allow: string[]): void {
    try {
      this.read(); // the file on disk, never the last good set: a broken hand edit must not be overwritten
    } catch (e) {
      throw new ConfigError(`rules.toml has errors; fix it before rho can save rules: ${(e as Error).message}`);
    }
    const next: Raw = { ...this.raw, allow: [...this.raw.allow] };
    for (const s of allow) if (!next.allow.includes(s)) next.allow.push(s);
    const set = parseFile(stringifyToml(next)).set; // reject unparseable rules before writing
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, HEADER + stringifyToml(next) + "\n");
    renameSync(tmp, this.path);
    this.raw = next;
    this.set = set;
    this.mtime = this.mtimeNow();
  }
}
