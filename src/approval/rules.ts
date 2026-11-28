import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
    if (/^(?:~|\/)?\/?\*+(?:\/\*+)*\/?$/.test(rule.arg.trim()) || /^\*/.test(rule.arg.trim()))
      return "a Write or Edit pre-grant must name a narrow path, not every file";
  }
  return undefined;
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

/** Non-Bash calls. Namespaced MCP calls always match as `mcp__<server>__<tool>`, never the bare name. */
export function matchesCall(rule: Rule, call: ToolCall, env: PathEnv): boolean {
  const tool = call.namespace?.startsWith("mcp__") && !call.tool.startsWith("mcp__") ? `${call.namespace}__${call.tool}` : call.tool;
  if (!matchesTool(rule, tool)) return false;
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

/** Where rho records the allow rules it saved. */
export interface SavedRules { list(): string[]; add(rules: string[]): void }

/**
 * rules.toml, read at startup and after rho's own write, never because the file changed underneath: a silent
 * edit by the agent must not widen the rules mid-run. A hand edit therefore applies after a restart, and rho
 * announces any allow rule it did not save itself.
 */
export class RuleFile {
  private raw: Raw = { allow: [], ask: [], deny: [] };
  private set: RuleSet = { allow: [], ask: [], deny: [] };
  private readonly announced = new Set<string>();

  constructor(private path: string, private logger: Logger = log, private saved?: SavedRules) {}

  private parse(): { raw: Raw; set: RuleSet } {
    if (!existsSync(this.path)) return { raw: { allow: [], ask: [], deny: [] }, set: { allow: [], ask: [], deny: [] } };
    return parseFile(readFileSync(this.path, "utf8"));
  }

  /** Warns once per rule about allow rules in the loaded file that rho did not save. */
  private announceStrangers(): void {
    if (!this.saved) return;
    const mine = new Set(this.saved.list());
    const strangers = this.raw.allow.filter((r) => !mine.has(r) && !this.announced.has(r));
    if (strangers.length === 0) return;
    for (const r of strangers) this.announced.add(r);
    this.logger.warn(`rules.toml has allow rules rho did not save: ${strangers.join(", ")}; they apply, but check they are yours`, "approval");
  }

  /** Startup: reads the file if it exists; throws ConfigError when it is bad. */
  load(): void {
    ({ raw: this.raw, set: this.set } = this.parse());
    this.announceStrangers();
  }

  /** The rules as loaded at startup or after rho's last write. */
  rules(): RuleSet {
    return this.set;
  }

  /** Raw TOML rule strings for UI inspection/removal. */
  rawRules(): Raw {
    return {
      allow: [...this.raw.allow],
      ask: [...this.raw.ask],
      deny: [...this.raw.deny],
    };
  }

  private mutateDisk(transform: (disk: Raw) => Raw, beforeAnnounce?: () => void): void {
    let disk: Raw;
    try {
      disk = this.parse().raw; // the file on disk, never the last good set: a broken hand edit must not be overwritten
    } catch (e) {
      throw new ConfigError(`rules.toml has errors; fix it before rho can save rules: ${(e as Error).message}`);
    }
    const next = transform(disk);
    const set = parseFile(stringifyToml(next)).set; // reject unparseable rules before writing
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, HEADER + stringifyToml(next) + "\n");
    renameSync(tmp, this.path);
    beforeAnnounce?.();
    this.raw = next;
    this.set = set;
    this.announceStrangers(); // the file just read also took in any hand edit made since startup
  }

  /** Adds new rules to allow (deduped); writes the whole file via temp file + rename. */
  append(allow: string[]): void {
    this.mutateDisk(
      (disk) => {
        const next: Raw = { ...disk, allow: [...disk.allow] };
        for (const s of allow) if (!next.allow.includes(s)) next.allow.push(s);
        return next;
      },
      () => this.saved?.add(allow),
    );
  }

  /** Removes one allow rule by index from disk and live memory. */
  removeAllowAt(index: number): boolean {
    let removed = false;
    this.mutateDisk((disk) => {
      if (index < 0 || index >= disk.allow.length) return disk;
      removed = true;
      return { ...disk, allow: disk.allow.filter((_, i) => i !== index) };
    });
    return removed;
  }
}
