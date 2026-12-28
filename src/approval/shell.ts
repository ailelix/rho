/**
 * Shell command analysis for rho v15 approval:
 * - Parses commands with tree-sitter-bash into verb-aware AST nodes.
 * - Detects Layer 1A Critical guards (catastrophic delete, fork bomb, block device destruction).
 * - Detects Layer 1B Normal guards (5 high-risk categories).
 * - Evaluates Layer 2 built-in safe Allowlist exemptions per guarded part.
 * - Collects nested command texts for strict Layer 0 deny/ask rule matching.
 */

import { posix } from "node:path";
import { parseShell, type SyntaxNode } from "./parser.ts";

/** Machine paths and resolver used for static guard and allowlist evaluation. */
export interface ShellEnv {
  home: string;
  workspace?: string;
  scratchDirs?: readonly string[];
  tmpDir?: string;
  resolvePath?: (path: string) => string;
}

export interface GuardedPart {
  /** Command text with wrappers stripped (for rule matching & alwaysRules). */
  text: string;
  /** Effective verb after stripping wrappers (e.g. "rm", "git", "systemctl"). */
  verb: string;
  /** Non-option/flag words after the verb, unquoted where static. */
  words: string[];
  /** Normal (1B) guard reasons hit by this part. */
  reasons: string[];
  /** True when the built-in Layer 2 allowlist waives every reason on this part. */
  builtInAllowed: boolean;
  /** True when the part contains command/process substitution (`$(…)`, backtick, `<(…)`). */
  substitution: boolean;
}

export interface CommandAnalysis {
  /** Layer 1A Critical guard reasons (bypass Allowlist). */
  critical: string[];
  /** Parsed command parts with Layer 1B reasons and built-in allowlist flags. */
  parts: GuardedPart[];
  /** Nested command texts (`sh -c`, substitutions, control flow) for strict `deny`/`ask` rule matching. */
  nested: string[];
}

// --- Wrapper stripping & rule-matching normalization (shared with rules.ts) ---

const WRAPPERS: RegExp[] = [
  /^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+/,
  /^timeout(?:\s+(?:-[sk]\s+\S+|-\S+))*\s+\d[\w.]*\s+/,
  /^nice(?:\s+(?:-n\s+-?\d+|-\d+|--adjustment=\S+))*\s+/,
  /^nohup\s+/,
  /^time(?:\s+-p)?\s+/,
  /^env(?:\s+(?:-i|-u\s+\S+|[A-Za-z_]\w*=\S*))*\s+/,
  /^stdbuf(?:\s+-[ioe]\S+)*\s+/,
  /^ionice(?:\s+(?:-c\s*\d+|-n\s*\d+|-t))*\s+/,
];

/** Strip leading wrappers (assignments, timeout, nice, nohup, time, env, stdbuf, ionice); collapses whitespace. `sudo` is kept. */
export function stripWrappers(part: string): string {
  let text = part.replace(/\s+/g, " ").trim();
  for (let again = true; again; ) {
    again = false;
    for (const re of WRAPPERS) {
      const stripped = text.replace(re, "");
      if (stripped !== text) {
        text = stripped;
        again = true;
      }
    }
  }
  return text;
}

const SUDO = /^sudo(?:\s+(?:-[uCgGhpRrTtU]\s+\S+|--[A-Za-z-]+=\S+|-{1,2}[A-Za-z-]+))*\s+/;
const COMMAND_PREFIXES: RegExp[] = [
  SUDO,
  /^(?:doas)(?:\s+(?:-u\s+\S+|-\S+))*\s+/,
  /^(?:command|exec|builtin)(?:\s+-\S+)*\s+/,
  /^\\/,
  /^[({!]+\s*/,
  /^\/(?:[^\s/]*\/)*(?=[^\s/]+(?:\s|$))/,
];

/**
 * Normalize a command for strict owner `deny`/`ask` rule matching: removes wrappers, `sudo`, `doas`,
 * `command`, `exec`, `builtin`, leading backslash/parens, and absolute binary paths.
 */
export function normalizeCommand(part: string): string {
  let text = stripWrappers(part);
  for (let again = true; again; ) {
    again = false;
    for (const re of COMMAND_PREFIXES) {
      const stripped = stripWrappers(text.replace(re, ""));
      if (stripped !== text) {
        text = stripped;
        again = true;
      }
    }
  }
  return text;
}

// --- Constants ---

const MAX_NESTED_DEPTH = 4;

const SHELL_VERBS = new Set(["sh", "bash", "zsh", "dash"]);
const DB_VERBS = new Set(["sqlite3", "psql", "mysql", "mariadb", "duckdb", "clickhouse-client", "sqlcmd"]);
const LOCAL_DB_VERBS = new Set(["sqlite3", "duckdb"]);
const CONTAINER_VERBS = new Set(["docker", "podman", "nerdctl"]);
const CONTAINER_DESTRUCTIVE = new Set(["stop", "kill", "restart", "rm", "rmi", "prune"]);
const CONTAINER_GROUPS = new Set(["container", "image", "volume", "network", "system", "builder", "buildx", "compose"]);
const SYSTEMCTL_DESTRUCTIVE = new Set(["stop", "disable", "mask", "kill", "restart", "isolate", "poweroff", "reboot", "halt"]);
const POWER_VERBS = new Set(["shutdown", "reboot", "poweroff", "halt"]);
const BLOCK_DESTRUCT_VERBS = new Set(["shred", "wipefs", "blkdiscard"]);

const REBUILDABLE_DIRS = new Set([
  "node_modules", "dist", "build", ".next", ".nuxt", ".svelte-kit",
  ".cache", ".parcel-cache", ".turbo", ".vite", "target", "__pycache__",
  ".pytest_cache", ".mypy_cache", ".ruff_cache", ".venv", "coverage",
]);

const SYSTEM_ROOTS = new Set(["/", "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/var", "/boot", "/sys", "/proc", "/dev"]);

const BLOCK_DEV_RE = /^\/dev\/(?:sd[a-z]+\d*|nvme\d+n\d+(?:p\d+)?|vd[a-z]+\d*|hd[a-z]+\d*|mmcblk\d+(?:p\d+)?|loop\d+(?:p\d+)?|disk\d+(?:s\d+)?|md\d+(?:p\d+)?|dm-\d+)$/;

const DESTRUCTIVE_SQL_RE = /\b(?:DROP\s+(?:IF\s+EXISTS\s+)?(?:TABLE|DATABASE|SCHEMA|INDEX|VIEW|USER|ROLE)|TRUNCATE\s+(?:TABLE\s+)?["`\w.])/i;
const DELETE_FROM_RE = /\bDELETE\s+FROM\s+/i;
const WHERE_RE = /\bWHERE\b/i;

const WRITE_REDIRECT_OPS = new Set([">", ">>", ">|", "&>", "&>>", "<>"]);
const REDIRECT_NODES = new Set(["file_redirect", "heredoc_redirect", "herestring_redirect"]);
const SKIP_ARG_NODES = new Set(["variable_assignment", "file_redirect", "heredoc_redirect", "herestring_redirect", "comment"]);

const DEST_WRITE_VERBS = new Set(["cp", "mv", "install", "ln", "rsync"]);
const TARGET_MUTATE_VERBS = new Set(["rm", "chmod", "chown", "truncate"]);

// Wrapper option flags that consume the next word.
const WRAPPER_VALUE_FLAGS: Record<string, Set<string>> = {
  sudo: new Set(["-u", "-g", "-C", "-h", "-p", "-R", "-r", "-t", "-T", "-U", "-D"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "-S", "--unset", "--chdir"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p", "-P", "-u"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  command: new Set([]),
  exec: new Set(["-a"]),
  builtin: new Set([]),
  time: new Set([]),
  nohup: new Set([]),
};
const EXEC_WRAPPERS = new Set(Object.keys(WRAPPER_VALUE_FLAGS));

// --- Word & value extraction ---

interface ParsedWord {
  raw: string;
  value: string;
  dynamic: boolean;
  quoted: boolean;
  hasSub: boolean;
  hasGlob: boolean;
}

const SUBSTITUTION_TYPES = new Set(["command_substitution", "process_substitution"]);

function unescapeDouble(s: string): string {
  return s.replace(/\\(["\\$`])/g, "$1");
}

function unescapeBare(s: string): string {
  return s.replace(/\\(.)/g, "$1");
}

function hasSubstitution(node: SyntaxNode): boolean {
  if (SUBSTITUTION_TYPES.has(node.type)) return true;
  for (const ch of node.children) {
    if (hasSubstitution(ch)) return true;
  }
  return false;
}

function extractWord(node: SyntaxNode): ParsedWord {
  switch (node.type) {
    case "raw_string": {
      const t = node.text;
      const value = t.length >= 2 && t.startsWith("'") && t.endsWith("'") ? t.slice(1, -1) : t;
      return { raw: t, value, dynamic: false, quoted: true, hasSub: false, hasGlob: false };
    }
    case "ansi_c_string": {
      const t = node.text;
      const inner = t.startsWith("$'") && t.endsWith("'") ? t.slice(2, -1) : t;
      const value = inner.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      return { raw: t, value, dynamic: false, quoted: true, hasSub: false, hasGlob: false };
    }
    case "string": {
      let value = "";
      let dynamic = false;
      let hasSub = false;
      for (const ch of node.namedChildren) {
        if (ch.type === "string_content") {
          value += unescapeDouble(ch.text);
        } else if (SUBSTITUTION_TYPES.has(ch.type)) {
          value += ch.text;
          dynamic = true;
          hasSub = true;
        } else if (ch.type === "simple_expansion" || ch.type === "expansion" || ch.type === "arithmetic_expansion") {
          value += ch.text;
          dynamic = true;
        } else {
          value += ch.text;
        }
      }
      return { raw: node.text, value, dynamic, quoted: true, hasSub, hasGlob: false };
    }
    case "concatenation": {
      let value = "";
      let dynamic = false;
      let quoted = false;
      let hasSub = false;
      let hasGlob = false;
      for (const ch of node.namedChildren) {
        const p = extractWord(ch);
        value += p.value;
        dynamic ||= p.dynamic;
        quoted ||= p.quoted;
        hasSub ||= p.hasSub;
        hasGlob ||= p.hasGlob;
      }
      return { raw: node.text, value, dynamic, quoted, hasSub, hasGlob };
    }
    case "simple_expansion":
    case "expansion":
    case "arithmetic_expansion":
      return { raw: node.text, value: node.text, dynamic: true, quoted: false, hasSub: false, hasGlob: false };
    case "command_substitution":
    case "process_substitution":
      return { raw: node.text, value: node.text, dynamic: true, quoted: false, hasSub: true, hasGlob: false };
    default: {
      const raw = node.text;
      const unescaped = unescapeBare(raw);
      // Only unquoted glob metacharacters count as globs.
      const hasGlob = /(?<!\\)[*?[]/.test(raw);
      return { raw, value: unescaped, dynamic: false, quoted: false, hasSub: false, hasGlob };
    }
  }
}

/** Expand leading ~, $HOME, ${HOME}, $TMPDIR, ${TMPDIR} when statically known; flag remaining $ or sub as dynamic. */
interface ResolvedPath {
  path: string;
  resolved: string;
  dirnameResolved: string;
  dynamic: boolean;
  glob: boolean;
  hasSub: boolean;
}

function expandKnownVars(rawValue: string, env: ShellEnv): { value: string; dynamic: boolean } {
  let value = rawValue;
  if (value === "~") value = env.home;
  else if (value.startsWith("~/")) value = posix.join(env.home, value.slice(2));

  let unresolvedDynamic = false;
  value = value.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (match, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare ?? "";
    if (name === "HOME") return env.home;
    if (name === "TMPDIR" && env.tmpDir) return env.tmpDir;
    unresolvedDynamic = true;
    return match;
  });

  // Any remaining complex ${...}, $(...), or backtick is dynamic.
  if (/\$\{|\$\(|`/.test(value)) unresolvedDynamic = true;
  return { value, dynamic: unresolvedDynamic };
}

function resolvePathInfo(
  word: ParsedWord,
  cwd: string | undefined,
  env: ShellEnv,
): ResolvedPath {
  const { value: expanded, dynamic: varDynamic } = expandKnownVars(word.value, env);
  const dynamic = varDynamic || word.hasSub || (!expanded.startsWith("/") && cwd === undefined);
  const abs = expanded.startsWith("/")
    ? posix.normalize(expanded)
    : cwd !== undefined
      ? posix.resolve(cwd, expanded)
      : expanded;
  const resolveFn = env.resolvePath ?? ((p: string) => p);
  const resolved = !dynamic ? resolveFn(abs) : abs;
  const parent = abs === "/" ? "/" : posix.dirname(abs);
  const dirnameResolved = !dynamic ? resolveFn(parent) : parent;
  return { path: abs, resolved, dirnameResolved, dynamic, glob: word.hasGlob, hasSub: word.hasSub };
}

function isWithinStrict(p: string, dir: string): boolean {
  return dir !== "/" && p.startsWith(`${dir}/`);
}

function isWithinOrEqual(p: string, dir: string): boolean {
  return dir !== "/" && (p === dir || p.startsWith(`${dir}/`));
}

function buildSafeDirs(env: ShellEnv): string[] {
  const resolveFn = env.resolvePath ?? ((p: string) => p);
  const homeNorm = posix.normalize(env.home);
  const homeReal = resolveFn(homeNorm);
  const candidates = [
    "/tmp",
    ...(env.tmpDir ? [env.tmpDir] : []),
    ...(env.workspace ? [env.workspace] : []),
    ...(env.scratchDirs ?? []),
  ];
  const out = new Set<string>();
  for (const c of candidates) {
    if (!c) continue;
    const norm = posix.normalize(c).replace(/\/+$/, "") || "/";
    if (norm === "/" || norm === homeNorm || norm === homeReal) continue;
    out.add(norm);
    const real = resolveFn(norm).replace(/\/+$/, "") || "/";
    if (real !== "/" && real !== homeNorm && real !== homeReal) out.add(real);
  }
  return [...out];
}

function isSafeTarget(info: ResolvedPath, safeDirs: readonly string[]): boolean {
  if (info.dynamic || info.hasSub) return false;
  // Logical path and resolved path must stay strictly inside a safe directory;
  // resolved parent may equal the safe directory itself (e.g. `/tmp/foo` has parent `/tmp`).
  return (
    safeDirs.some((d) => isWithinStrict(info.path, d)) &&
    safeDirs.some((d) => isWithinStrict(info.resolved, d)) &&
    safeDirs.some((d) => isWithinOrEqual(info.dirnameResolved, d))
  );
}

function isRebuildableTarget(info: ResolvedPath): boolean {
  if (info.dynamic || info.hasSub || info.glob) return false;
  const base = posix.basename(info.path);
  if (!REBUILDABLE_DIRS.has(base)) return false;
  if (info.dirnameResolved === "/" || SYSTEM_ROOTS.has(info.dirnameResolved)) return false;
  return true;
}

/** Returns true if `abs` is `/`, `home`, or an ancestor of `home` (stripping trailing `/*` or `/**` globs). */
function isRootOrHomeAncestor(info: ResolvedPath, home: string): boolean {
  if (info.dynamic && !info.path.startsWith("/") && info.path !== "~") return false;
  // Strip trailing glob segment such as `/*`, `/**`, `/*/` so `rm -rf /*` and `rm -rf ~/*` normalize to `/` and `~`.
  const stripped = info.path.replace(/\/\*+\/?$/, "") || "/";
  const p = stripped.length > 1 ? stripped.replace(/\/+$/, "") : stripped;
  const h = home.length > 1 ? home.replace(/\/+$/, "") : home;
  if (p === "/" || p === h) return true;
  if (p.startsWith("/") && h.startsWith(`${p}/`)) return true;
  return false;
}

function isProtectedWriteDir(info: ResolvedPath, home: string, resolveFn: (p: string) => string): "/etc" | "~/.ssh" | undefined {
  if (info.dynamic) return undefined;
  const etcReal = resolveFn("/etc");
  const sshNorm = posix.join(home, ".ssh");
  const sshReal = resolveFn(sshNorm);
  const paths = [info.path, info.resolved];
  if (paths.some((p) => isWithinOrEqual(p, "/etc") || isWithinOrEqual(p, etcReal))) return "/etc";
  if (paths.some((p) => isWithinOrEqual(p, sshNorm) || isWithinOrEqual(p, sshReal))) return "~/.ssh";
  return undefined;
}

function isBlockDevice(word: ParsedWord): boolean {
  return !word.dynamic && BLOCK_DEV_RE.test(word.value);
}

// --- Command unwrapping ---

interface UnwrappedCmd {
  verb: string;
  args: ParsedWord[];
  /** Non-option words after verb (for `GuardedPart.words`). */
  words: string[];
  /** Raw text with leading non-sudo wrappers stripped. */
  text: string;
}

const isEnvAssignment = (w: ParsedWord) => !w.quoted && /^[A-Za-z_]\w*=/.test(w.raw);

function unwrapWords(rawWords: ParsedWord[], fullText: string): UnwrappedCmd {
  let i = 0;
  while (i < rawWords.length) {
    const w = rawWords[i]!;
    if (isEnvAssignment(w)) { i++; continue; }
    const base = posix.basename(w.value.replace(/^\\/, ""));
    if (!EXEC_WRAPPERS.has(base)) break;
    i++;
    const takesValue = WRAPPER_VALUE_FLAGS[base]!;
    // Skip wrapper's own flags and (for env) assignments or (for timeout) duration.
    while (i < rawWords.length) {
      const arg = rawWords[i]!;
      if (arg.value === "--") { i++; break; }
      if (base === "env" && isEnvAssignment(arg)) { i++; continue; }
      if (arg.value.startsWith("-") && arg.value.length > 1) {
        const flag = arg.value;
        i++;
        if (!flag.includes("=") && takesValue.has(flag) && i < rawWords.length) i++;
        continue;
      }
      if (base === "timeout" && /^\d[\w.]*$/.test(arg.value)) { i++; break; }
      break;
    }
  }
  const verbWord = rawWords[i];
  const verb = verbWord ? posix.basename(verbWord.value.replace(/^\\/, "")) : "";
  const args = verbWord ? rawWords.slice(i + 1) : [];
  const words = extractPositionalWords(args);
  return { verb, args, words, text: stripWrappers(fullText) };
}

function extractPositionalWords(args: ParsedWord[]): string[] {
  const out: string[] = [];
  let afterDD = false;
  for (const a of args) {
    if (!afterDD && a.value === "--") { afterDD = true; continue; }
    if (!afterDD && a.value.startsWith("-") && a.value.length > 1) continue;
    out.push(a.value);
  }
  return out;
}

// --- Redirection extraction ---

interface RedirectInfo {
  op: string;
  target?: ParsedWord;
  heredocText?: string;
}

function extractRedirects(nodes: SyntaxNode[]): RedirectInfo[] {
  const out: RedirectInfo[] = [];
  for (const n of nodes) {
    if (n.type === "file_redirect") {
      const opNode = n.children.find((c) => WRITE_REDIRECT_OPS.has(c.text) || c.text === "<");
      const dest = n.childForFieldName("destination");
      if (opNode && dest) out.push({ op: opNode.text, target: extractWord(dest) });
    } else if (n.type === "heredoc_redirect") {
      const body = n.namedChildren.find((c) => c.type === "heredoc_body");
      if (body) out.push({ op: "<<", heredocText: body.text });
    } else if (n.type === "herestring_redirect") {
      const val = n.namedChildren[0];
      if (val) out.push({ op: "<<<", heredocText: extractWord(val).value });
    }
  }
  return out;
}

// --- Option parsing helpers ---

function hasRmRecursiveFlag(args: ParsedWord[]): { recursive: boolean; noPreserveRoot: boolean; targets: ParsedWord[] } {
  let recursive = false;
  let noPreserveRoot = false;
  const targets: ParsedWord[] = [];
  let afterDD = false;
  for (const a of args) {
    if (!afterDD && a.value === "--") { afterDD = true; continue; }
    if (!afterDD && a.value.startsWith("-") && a.value.length > 1) {
      if (a.value === "--recursive") recursive = true;
      else if (a.value === "--no-preserve-root") noPreserveRoot = true;
      else if (!a.value.startsWith("--") && /[rR]/.test(a.value.slice(1))) recursive = true;
      continue;
    }
    targets.push(a);
  }
  return { recursive, noPreserveRoot, targets };
}

function parseFind(args: ParsedWord[]): { roots: ParsedWord[]; deletes: boolean; execRm: boolean; execRmRecursive: boolean } {
  const roots: ParsedWord[] = [];
  let inExpr = false;
  let deletes = false;
  let execRm = false;
  let execRmRecursive = false;
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.value;
    if (!inExpr && (v.startsWith("-") || v === "(" || v === "!" || v === "\\(")) inExpr = true;
    if (!inExpr) {
      roots.push(args[i]!);
      continue;
    }
    if (v === "-delete") {
      deletes = true;
    } else if (v === "-exec" || v === "-execdir") {
      const cmdWord = args[i + 1];
      if (cmdWord && posix.basename(cmdWord.value) === "rm") {
        execRm = true;
        for (let j = i + 2; j < args.length; j++) {
          const t = args[j]!.value;
          if (t === ";" || t === "+") break;
          if (t === "--recursive" || (t.startsWith("-") && !t.startsWith("--") && /[rR]/.test(t.slice(1)))) {
            execRmRecursive = true;
          }
        }
      }
    }
  }
  return { roots, deletes, execRm, execRmRecursive };
}

const XARGS_VALUE_FLAGS = new Set(["-a", "-d", "-E", "-I", "-L", "-n", "-P", "-s", "--arg-file", "--delimiter", "--eof", "--replace", "--max-lines", "--max-args", "--max-procs", "--max-chars"]);

function parseXargs(args: ParsedWord[]): { cmdVerb: string; cmdArgs: ParsedWord[] } {
  let i = 0;
  while (i < args.length) {
    const v = args[i]!.value;
    if (v === "--") { i++; break; }
    if (v.startsWith("-") && v.length > 1) {
      i++;
      if (!v.includes("=") && XARGS_VALUE_FLAGS.has(v) && i < args.length) i++;
      continue;
    }
    break;
  }
  if (i >= args.length) return { cmdVerb: "", cmdArgs: [] };
  const cmdVerb = posix.basename(args[i]!.value.replace(/^\\/, ""));
  return { cmdVerb, cmdArgs: args.slice(i + 1) };
}

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--super-prefix", "--config-env"]);

function parseGit(args: ParsedWord[]): { sub: string; rest: ParsedWord[] } {
  let i = 0;
  while (i < args.length) {
    const v = args[i]!.value;
    if (v === "--") { i++; break; }
    if (v.startsWith("-") && v.length > 1) {
      i++;
      if (!v.includes("=") && GIT_VALUE_FLAGS.has(v) && i < args.length) i++;
      continue;
    }
    break;
  }
  return { sub: args[i]?.value ?? "", rest: args.slice(i + 1) };
}

const SYSTEMCTL_VALUE_FLAGS = new Set(["-H", "--host", "-M", "--machine", "-t", "--type", "--state", "-p", "--property", "--root"]);

function parseSystemctlSub(args: ParsedWord[]): string {
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.value;
    if (v === "--") return args[i + 1]?.value ?? "";
    if (v.startsWith("-") && v.length > 1) {
      if (!v.includes("=") && SYSTEMCTL_VALUE_FLAGS.has(v)) i++;
      continue;
    }
    return v;
  }
  return "";
}

const CONTAINER_VALUE_FLAGS = new Set(["-H", "--host", "-c", "--context", "--config", "-l", "--log-level", "-f", "--file", "-p", "--project-name", "--profile", "--env-file"]);

function parseContainerSub(args: ParsedWord[]): { sub: string; nestedSub: string } {
  const words: string[] = [];
  for (let i = 0; i < args.length && words.length < 2; i++) {
    const v = args[i]!.value;
    if (v === "--") {
      if (args[i + 1]) words.push(args[i + 1]!.value);
      break;
    }
    if (v.startsWith("-") && v.length > 1) {
      if (!v.includes("=") && CONTAINER_VALUE_FLAGS.has(v)) i++;
      continue;
    }
    words.push(v);
  }
  return { sub: words[0] ?? "", nestedSub: words[1] ?? "" };
}

function isWorldWritableChmod(args: ParsedWord[]): boolean {
  let mode: string | undefined;
  for (const a of args) {
    if (a.value === "--") break;
    if (a.value.startsWith("-") && a.value.length > 1) continue;
    mode = a.value;
    break;
  }
  if (!mode) return false;
  if (/^[0-7]?777$/.test(mode)) return true;
  if (/^(?:a|ugo|o)\+rwx$/.test(mode)) return true;
  if (/^a\+[rwx]*w[rwx]*$/.test(mode)) return true;
  return false;
}

function isDestructiveSql(sql: string): boolean {
  if (DESTRUCTIVE_SQL_RE.test(sql)) return true;
  // Split statements on ';' and check each DELETE FROM for a WHERE clause.
  for (const stmt of sql.split(";")) {
    if (DELETE_FROM_RE.test(stmt) && !WHERE_RE.test(stmt)) return true;
  }
  return false;
}

function collectSqlStrings(verb: string, args: ParsedWord[], stdinText: string | undefined): string[] {
  const sqls: string[] = [];
  if (stdinText) sqls.push(stdinText);
  const sqlFlags = new Set(["-c", "-e", "-Q", "-cmd", "--command", "--execute", "--query"]);
  const valueFlags = new Set(["-U", "-u", "-h", "-p", "-P", "-d", "-D", "-f", "-F", "-S", "-w", "--user", "--username", "--host", "--port", "--dbname", "--database", "--file"]);
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.value;
    if (v === "--") {
      for (let j = i + 1; j < args.length; j++) positionals.push(args[j]!.value);
      break;
    }
    const eq = v.indexOf("=");
    if (eq > 0 && sqlFlags.has(v.slice(0, eq))) {
      sqls.push(v.slice(eq + 1));
      continue;
    }
    if (sqlFlags.has(v) && i + 1 < args.length) {
      sqls.push(args[++i]!.value);
      continue;
    }
    if (v.startsWith("-") && v.length > 1) {
      if (eq < 0 && valueFlags.has(v) && i + 1 < args.length) i++;
      continue;
    }
    positionals.push(v);
  }
  // For sqlite3/duckdb, positionals[0] is the DB path and subsequent positionals are SQL commands.
  // For other DB CLIs, check all positional args.
  const start = LOCAL_DB_VERBS.has(verb) ? 1 : 0;
  for (let i = start; i < positionals.length; i++) sqls.push(positionals[i]!);
  return sqls;
}

function findLocalDbTarget(args: ParsedWord[]): ParsedWord | undefined {
  const valueFlags = new Set(["-cmd", "-c", "-e", "-separator", "-nullvalue", "-init", "-batch"]);
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!.value;
    if (v === "--") return args[i + 1];
    if (v.startsWith("-") && v.length > 1) {
      if (!v.includes("=") && valueFlags.has(v)) i++;
      continue;
    }
    return args[i];
  }
  return undefined;
}

function extractWriteTargets(verb: string, args: ParsedWord[]): ParsedWord[] {
  if (verb === "tee") return args.filter((a) => !(a.value.startsWith("-") && a.value.length > 1));
  if (DEST_WRITE_VERBS.has(verb)) {
    const positionals: ParsedWord[] = [];
    for (let i = 0; i < args.length; i++) {
      const v = args[i]!.value;
      if (v === "--") {
        for (let j = i + 1; j < args.length; j++) positionals.push(args[j]!);
        break;
      }
      if (v.startsWith("--target-directory=")) return [{ raw: v.slice(19), value: v.slice(19), dynamic: v.includes("$"), quoted: false, hasSub: false, hasGlob: false }];
      if ((v === "-t" || v === "--target-directory") && i + 1 < args.length) return [args[++i]!];
      if (v.startsWith("-") && v.length > 1) {
        if ((v === "-m" || v === "-o" || v === "-g" || v === "-S") && i + 1 < args.length) i++;
        continue;
      }
      positionals.push(args[i]!);
    }
    return positionals.length > 0 ? [positionals[positionals.length - 1]!] : [];
  }
  if (TARGET_MUTATE_VERBS.has(verb)) {
    const positionals: ParsedWord[] = [];
    let afterDD = false;
    for (let i = 0; i < args.length; i++) {
      const v = args[i]!.value;
      if (!afterDD && v === "--") { afterDD = true; continue; }
      if (!afterDD && v.startsWith("-") && v !== "-" && v.length > 1) {
        if (verb === "truncate" && (v === "-s" || v === "--size" || v === "-r") && i + 1 < args.length) i++;
        continue;
      }
      positionals.push(args[i]!);
    }
    // For chmod/chown, the first positional is mode/owner; the rest are paths.
    return verb === "chmod" || verb === "chown" ? positionals.slice(1) : positionals;
  }
  if (verb === "sed") {
    let inPlace = false;
    let hasScriptFlag = false;
    const positionals: ParsedWord[] = [];
    for (let i = 0; i < args.length; i++) {
      const v = args[i]!.value;
      if (v === "--") {
        for (let j = i + 1; j < args.length; j++) positionals.push(args[j]!);
        break;
      }
      if (v === "--in-place" || v.startsWith("--in-place=")) { inPlace = true; continue; }
      if (v === "-e" || v === "--expression" || v === "-f" || v === "--file") {
        hasScriptFlag = true;
        i++;
        continue;
      }
      if (v.startsWith("-") && v.length > 1 && !v.startsWith("--")) {
        if (v.includes("i")) inPlace = true;
        if (v.includes("e") || v.includes("f")) hasScriptFlag = true;
        continue;
      }
      if (v.startsWith("--")) continue;
      positionals.push(args[i]!);
    }
    if (!inPlace) return [];
    return hasScriptFlag ? positionals : positionals.slice(1);
  }
  return [];
}

function isKillProbe(args: ParsedWord[]): boolean {
  if (args.length === 0) return false;
  const first = args[0]!.value;
  if (first === "-0" || first === "-l" || first === "-L" || first === "--list") return true;
  if ((first === "-s" || first === "--signal") && args[1]?.value === "0") return true;
  return false;
}

function isForkBombFunc(node: SyntaxNode): boolean {
  const nameNode = node.childForFieldName("name");
  const bodyNode = node.childForFieldName("body");
  if (!nameNode || !bodyNode) return false;
  const name = nameNode.text.trim();
  if (!name) return false;
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|[\\s;{])${esc}\\s*\\|\\s*${esc}\\s*&`);
  return re.test(bodyNode.text);
}

// --- Lexical catastrophic fallback (only when tree-sitter reports parse errors) ---

const LEXICAL_FORK_BOMB = /(?:\b(\w+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&|:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&|function\s+(\w+)(?:\s*\(\s*\))?\s*\{\s*\2\s*\|\s*\2\s*&)/;
const LEXICAL_RM_CRITICAL = /(?:^|[;&|(\n])\s*(?:sudo\s+)?rm\b[^;&|\n]*(?:--no-preserve-root|(?:-[a-zA-Z]*[rR]|--recursive)\b[^;&|\n]*\s(?:\/|\/\*|~|~\/\*|\$HOME|\$HOME\/\*)(?:\s|$|[;&|)]))/;
const LEXICAL_BLOCK_DEV = /(?:^|[;&|(\n])\s*(?:sudo\s+)?(?:mkfs(?:\.\w+)?|wipefs|blkdiscard|shred)\b/;
const LEXICAL_DD_DEV = /(?:^|[;&|(\n])\s*(?:sudo\s+)?dd\b[^;&|\n]*\bof=\/dev\/(?:sd[a-z]+\d*|nvme\d+n\d+(?:p\d+)?|vd[a-z]+\d*|hd[a-z]+\d*|mmcblk\d+(?:p\d+)?|loop\d+(?:p\d+)?|disk\d+(?:s\d+)?|md\d+(?:p\d+)?|dm-\d+)/;
const LEXICAL_REDIR_DEV = />>?\s*\/dev\/(?:sd[a-z]+\d*|nvme\d+n\d+(?:p\d+)?|vd[a-z]+\d*|hd[a-z]+\d*|mmcblk\d+(?:p\d+)?|loop\d+(?:p\d+)?|disk\d+(?:s\d+)?|md\d+(?:p\d+)?|dm-\d+)\b/;

function lexicalCriticalCheck(command: string, critical: string[]): void {
  if (LEXICAL_FORK_BOMB.test(command)) addUnique(critical, "fork bomb");
  if (LEXICAL_RM_CRITICAL.test(command)) addUnique(critical, "catastrophic recursive deletion");
  if (LEXICAL_BLOCK_DEV.test(command)) addUnique(critical, "destroys or formats a block device");
  if (LEXICAL_DD_DEV.test(command)) addUnique(critical, "writes directly to a block device");
  if (LEXICAL_REDIR_DEV.test(command)) addUnique(critical, "writes directly to a block device");
}

function addUnique(list: string[], item: string): void {
  if (!list.includes(item)) list.push(item);
}

// --- Pipeline stdin helper ---

function literalStdoutOf(cmd: UnwrappedCmd): string | undefined {
  if (cmd.verb !== "echo" && cmd.verb !== "printf") return undefined;
  const parts: string[] = [];
  for (const a of cmd.args) {
    if (cmd.verb === "echo" && parts.length === 0 && (a.value === "-n" || a.value === "-e" || a.value === "-E")) continue;
    if (a.hasSub) return undefined;
    parts.push(a.value);
  }
  return parts.join(" ");
}

// --- Main analysis ---

interface AnalysisState {
  env: ShellEnv;
  safeDirs: string[];
  resolveFn: (p: string) => string;
  critical: string[];
  parts: GuardedPart[];
  nested: string[];
}

interface FindContext {
  criticalRoot: boolean;
  safeRoots: boolean;
}

interface PipeContext {
  stdinText?: string;
  findCtx?: FindContext;
}

function analyzeCommandNode(
  cmdNode: SyntaxNode,
  extraRedirects: RedirectInfo[],
  cwd: string | undefined,
  pipe: PipeContext,
  depth: number,
  isNested: boolean,
  state: AnalysisState,
): { nextCwd: string | undefined; outPipe: PipeContext } {
  const rawArgNodes: SyntaxNode[] = [];
  const cmdRedirects: SyntaxNode[] = [];
  for (const ch of cmdNode.namedChildren) {
    if (REDIRECT_NODES.has(ch.type)) {
      cmdRedirects.push(ch);
      continue;
    }
    if (SKIP_ARG_NODES.has(ch.type)) continue;
    rawArgNodes.push(ch);
  }
  const rawWords = rawArgNodes.map(extractWord);
  const cmd = unwrapWords(rawWords, cmdNode.text);
  const redirects = [...extractRedirects(cmdRedirects), ...extraRedirects];
  const heredocText = redirects.find((r) => r.heredocText !== undefined)?.heredocText;
  const stdinText = heredocText ?? pipe.stdinText;
  const sub = hasSubstitution(cmdNode);

  if (isNested && cmd.text) addUnique(state.nested, cmd.text);

  // Also walk command/process substitutions inside this command node.
  walkSubstitutions(cmdNode, cwd, depth + 1, state);

  // Update cwd for `cd` (static target propagates; dynamic target poisons cwd to undefined).
  let nextCwd = cwd;
  if (cmd.verb === "cd") {
    if (cmd.args.length === 0) {
      nextCwd = state.env.home;
    } else {
      const target = cmd.args.find((a) => !a.value.startsWith("-") || a.value === "-");
      if (!target || target.value === "-") {
        nextCwd = undefined;
      } else {
        const info = resolvePathInfo(target, cwd, state.env);
        nextCwd = info.dynamic || info.glob ? undefined : info.resolved;
      }
    }
  }

  // Handle nested shell invocation: `sh -c "..."`, `bash -c "..."`, etc.
  if (SHELL_VERBS.has(cmd.verb) && depth < MAX_NESTED_DEPTH) {
    for (let i = 0; i < cmd.args.length; i++) {
      const a = cmd.args[i]!;
      if (a.value === "-c" || (a.value.startsWith("-") && !a.value.startsWith("--") && a.value.includes("c"))) {
        const script = cmd.args[i + 1];
        if (script && !script.dynamic) {
          addUnique(state.nested, script.value);
          analyzeSubtree(script.value, cwd, depth + 1, state);
        }
        break;
      }
    }
    if (stdinText && !cmd.args.some((a) => a.value === "-c")) {
      addUnique(state.nested, stdinText);
      analyzeSubtree(stdinText, cwd, depth + 1, state);
    }
  }

  const reasons: string[] = [];
  let deleteReason = false;
  let dbReason = false;
  let deleteWaived = true;
  let dbWaived = true;
  let findCtx: FindContext | undefined;

  // --- Layer 1A & 1B checks ---

  // Block device redirections & /etc or ~/.ssh redirections
  for (const r of redirects) {
    if (!WRITE_REDIRECT_OPS.has(r.op) || !r.target) continue;
    if (isBlockDevice(r.target)) {
      addUnique(state.critical, "writes directly to a block device");
    } else {
      const info = resolvePathInfo(r.target, cwd, state.env);
      const prot = isProtectedWriteDir(info, state.env.home, state.resolveFn);
      if (prot) addUnique(reasons, `writes into ${prot}`);
    }
  }

  // Block device destruction verbs
  if (cmd.verb.startsWith("mkfs") || BLOCK_DESTRUCT_VERBS.has(cmd.verb)) {
    addUnique(state.critical, "destroys or formats a block device");
  }
  if (cmd.verb === "dd") {
    for (const a of cmd.args) {
      if (a.value.startsWith("of=") && BLOCK_DEV_RE.test(a.value.slice(3))) {
        addUnique(state.critical, "writes directly to a block device");
      }
    }
  }
  if (cmd.verb === "tee") {
    for (const t of extractWriteTargets("tee", cmd.args)) {
      if (isBlockDevice(t)) addUnique(state.critical, "writes directly to a block device");
    }
  }

  // Category 1: Recursive / bulk deletion
  if (cmd.verb === "rm") {
    const { recursive, noPreserveRoot, targets } = hasRmRecursiveFlag(cmd.args);
    if (noPreserveRoot) addUnique(state.critical, "rm --no-preserve-root");
    if (recursive || noPreserveRoot) {
      const infos = targets.map((t) => resolvePathInfo(t, cwd, state.env));
      if (infos.some((info) => isRootOrHomeAncestor(info, state.env.home))) {
        addUnique(state.critical, "catastrophic recursive deletion");
      }
      addUnique(reasons, "recursive deletion");
      deleteReason = true;
      deleteWaived =
        !noPreserveRoot &&
        infos.length > 0 &&
        infos.every((info) => isSafeTarget(info, state.safeDirs) || isRebuildableTarget(info));
    }
  } else if (cmd.verb === "find") {
    const { roots, deletes, execRm } = parseFind(cmd.args);
    const rootInfos = roots.length > 0
      ? roots.map((r) => resolvePathInfo(r, cwd, state.env))
      : cwd !== undefined
        ? [{ path: cwd, resolved: state.resolveFn(cwd), dirnameResolved: state.resolveFn(posix.dirname(cwd)), dynamic: false, glob: false, hasSub: false }]
        : [];
    const criticalRoot = rootInfos.some((info) => isRootOrHomeAncestor(info, state.env.home));
    const safeRoots = rootInfos.length > 0 && rootInfos.every((info) => isSafeTarget(info, state.safeDirs));
    findCtx = { criticalRoot, safeRoots };
    if (deletes || execRm) {
      if (criticalRoot) addUnique(state.critical, "catastrophic recursive deletion");
      addUnique(reasons, "recursive deletion");
      deleteReason = true;
      deleteWaived = safeRoots;
    }
  } else if (cmd.verb === "xargs") {
    const { cmdVerb, cmdArgs } = parseXargs(cmd.args);
    if (cmdVerb === "rm") {
      const { recursive, noPreserveRoot, targets } = hasRmRecursiveFlag(cmdArgs);
      if (noPreserveRoot) addUnique(state.critical, "rm --no-preserve-root");
      const targetInfos = targets.map((t) => resolvePathInfo(t, cwd, state.env));
      if (
        (recursive && pipe.findCtx?.criticalRoot) ||
        targetInfos.some((info) => isRootOrHomeAncestor(info, state.env.home))
      ) {
        addUnique(state.critical, "catastrophic recursive deletion");
      }
      addUnique(reasons, "bulk deletion via xargs rm");
      deleteReason = true;
      deleteWaived =
        !noPreserveRoot &&
        ((pipe.findCtx !== undefined && pipe.findCtx.safeRoots) ||
          (targetInfos.length > 0 && targetInfos.every((info) => isSafeTarget(info, state.safeDirs) || isRebuildableTarget(info))));
    }
  }

  // Category 2: Destructive git
  if (cmd.verb === "git") {
    const { sub, rest } = parseGit(cmd.args);
    if (sub === "push") {
      let force = false;
      for (const a of rest) {
        if (a.value === "--") break;
        if (a.value === "--force" || a.value === "--force-with-lease" || a.value.startsWith("--force-with-lease=")) {
          force = true;
        } else if (a.value.startsWith("-") && !a.value.startsWith("--") && a.value.includes("f")) {
          force = true;
        }
      }
      if (force) addUnique(reasons, "destructive git push");
    } else if (sub === "reset") {
      for (const a of rest) {
        if (a.value === "--") break;
        if (a.value === "--hard") {
          addUnique(reasons, "destructive git reset --hard");
          break;
        }
      }
    } else if (sub === "clean") {
      let force = false;
      let dryRun = false;
      for (const a of rest) {
        if (a.value === "--") break;
        if (a.value === "--dry-run") dryRun = true;
        else if (a.value === "--force") force = true;
        else if (a.value.startsWith("-") && !a.value.startsWith("--")) {
          if (a.value.includes("n")) dryRun = true;
          if (a.value.includes("f")) force = true;
        }
      }
      if (force && !dryRun) addUnique(reasons, "destructive git clean");
    }
  }

  // Category 3: System-level mutations
  if (POWER_VERBS.has(cmd.verb)) {
    addUnique(reasons, `system power command (${cmd.verb})`);
  } else if (cmd.verb === "init" && (cmd.args[0]?.value === "0" || cmd.args[0]?.value === "6")) {
    addUnique(reasons, `system power command (init ${cmd.args[0]!.value})`);
  } else if (cmd.verb === "systemctl") {
    const sub = parseSystemctlSub(cmd.args);
    if (SYSTEMCTL_DESTRUCTIVE.has(sub)) addUnique(reasons, `systemctl ${sub}`);
  } else if (cmd.verb === "service") {
    const action = cmd.words[1];
    if (action === "stop" || action === "restart") addUnique(reasons, `service ${action}`);
  } else if (cmd.verb === "chmod" && isWorldWritableChmod(cmd.args)) {
    addUnique(reasons, "chmod world-writable");
  }

  if (cmd.verb === "tee" || DEST_WRITE_VERBS.has(cmd.verb) || TARGET_MUTATE_VERBS.has(cmd.verb) || cmd.verb === "sed") {
    for (const target of extractWriteTargets(cmd.verb, cmd.args)) {
      const info = resolvePathInfo(target, cwd, state.env);
      const prot = isProtectedWriteDir(info, state.env.home, state.resolveFn);
      if (prot) addUnique(reasons, `writes into ${prot}`);
    }
  }

  // Category 4: Destructive database queries
  if (DB_VERBS.has(cmd.verb)) {
    const sqls = collectSqlStrings(cmd.verb, cmd.args, stdinText);
    if (sqls.some(isDestructiveSql)) {
      addUnique(reasons, `destructive database query (${cmd.verb})`);
      dbReason = true;
      if (LOCAL_DB_VERBS.has(cmd.verb)) {
        const target = findLocalDbTarget(cmd.args);
        if (target) {
          if (target.value === ":memory:") {
            dbWaived = true;
          } else {
            const info = resolvePathInfo(target, cwd, state.env);
            dbWaived = isSafeTarget(info, state.safeDirs);
          }
        } else {
          dbWaived = false;
        }
      } else {
        dbWaived = false;
      }
    }
  }

  // Category 5: Process & container disruption
  if (cmd.verb === "kill") {
    if (!isKillProbe(cmd.args)) addUnique(reasons, "stops or kills a process");
  } else if (cmd.verb === "pkill" || cmd.verb === "killall") {
    addUnique(reasons, "stops or kills a process");
  } else if (CONTAINER_VERBS.has(cmd.verb)) {
    const { sub, nestedSub } = parseContainerSub(cmd.args);
    if (CONTAINER_DESTRUCTIVE.has(sub) || (CONTAINER_GROUPS.has(sub) && CONTAINER_DESTRUCTIVE.has(nestedSub))) {
      addUnique(reasons, `container disruption (${cmd.verb} ${sub})`);
    }
  }

  // Part is built-in allowed only if every reason hit is covered by a waived exemption.
  const hasOtherReason = reasons.some((r) => {
    if (deleteReason && (r === "recursive deletion" || r === "bulk deletion via xargs rm")) return false;
    if (dbReason && r.startsWith("destructive database query (")) return false;
    return true;
  });
  const builtInAllowed =
    reasons.length > 0 &&
    !hasOtherReason &&
    (!deleteReason || deleteWaived) &&
    (!dbReason || dbWaived);

  state.parts.push({
    text: cmd.text,
    verb: cmd.verb,
    words: cmd.words,
    reasons,
    builtInAllowed,
    substitution: sub,
  });

  const outStdin = literalStdoutOf(cmd);
  return { nextCwd, outPipe: { ...(outStdin !== undefined ? { stdinText: outStdin } : {}), ...(findCtx ? { findCtx } : {}) } };
}

function walkSubstitutions(node: SyntaxNode, cwd: string | undefined, depth: number, state: AnalysisState): void {
  if (depth > MAX_NESTED_DEPTH) return;
  for (const ch of node.namedChildren) {
    if (SUBSTITUTION_TYPES.has(ch.type)) {
      walkNode(ch, [], cwd, {}, depth, true, state);
    } else if (ch.type !== "raw_string") {
      walkSubstitutions(ch, cwd, depth, state);
    }
  }
}

function walkNode(
  node: SyntaxNode,
  extraRedirects: RedirectInfo[],
  cwd: string | undefined,
  pipe: PipeContext,
  depth: number,
  isNested: boolean,
  state: AnalysisState,
): string | undefined {
  switch (node.type) {
    case "program":
    case "compound_statement":
    case "command_substitution":
    case "process_substitution":
    case "do_group":
    case "elif_clause":
    case "else_clause":
    case "case_item": {
      let cur = cwd;
      for (const ch of node.namedChildren) {
        if (ch.type === "comment") continue;
        cur = walkNode(ch, [], cur, {}, depth, isNested, state);
      }
      return cur;
    }
    case "subshell": {
      for (const ch of node.namedChildren) {
        walkNode(ch, [], cwd, {}, depth, isNested, state);
      }
      return cwd;
    }
    case "list": {
      let curCwd = cwd;
      let prevOp: string | undefined;
      for (const ch of node.children) {
        if (ch.type === "&&" || ch.type === "||" || ch.type === ";" || ch.type === "&") {
          prevOp = ch.text;
          continue;
        }
        if (!ch.isNamed || ch.type === "comment") continue;
        const inputCwd = prevOp === undefined || prevOp === "&&" ? curCwd : curCwd === cwd ? cwd : undefined;
        const after = walkNode(ch, [], inputCwd, {}, depth, isNested, state);
        curCwd = after;
      }
      return curCwd;
    }
    case "pipeline": {
      let curPipe: PipeContext = pipe;
      const cmds = node.namedChildren.filter((c) => c.type !== "comment");
      for (const ch of cmds) {
        if (ch.type === "command") {
          const res = analyzeCommandNode(ch, [], cwd, curPipe, depth, isNested, state);
          curPipe = res.outPipe;
        } else if (ch.type === "redirected_statement") {
          curPipe = walkRedirected(ch, cwd, curPipe, depth, isNested, state).outPipe;
        } else {
          walkNode(ch, [], cwd, curPipe, depth, isNested, state);
          curPipe = {};
        }
      }
      return cwd;
    }
    case "redirected_statement":
      return walkRedirected(node, cwd, pipe, depth, isNested, state).nextCwd;
    case "command":
      return analyzeCommandNode(node, extraRedirects, cwd, pipe, depth, isNested, state).nextCwd;
    case "function_definition": {
      if (isForkBombFunc(node)) addUnique(state.critical, "fork bomb");
      const body = node.childForFieldName("body");
      if (body) walkNode(body, [], cwd, {}, depth, true, state);
      return cwd;
    }
    case "negated_command": {
      for (const ch of node.namedChildren) walkNode(ch, [], cwd, pipe, depth, isNested, state);
      return cwd;
    }
    case "if_statement":
    case "while_statement":
    case "for_statement":
    case "c_style_for_statement":
    case "case_statement": {
      for (const ch of node.namedChildren) {
        if (ch.type === "variable_name" || ch.type === "comment") continue;
        walkNode(ch, [], cwd, {}, depth, true, state);
      }
      return undefined;
    }
    default: {
      for (const ch of node.namedChildren) {
        if (ch.type === "comment") continue;
        walkNode(ch, [], cwd, {}, depth, isNested, state);
      }
      return cwd;
    }
  }
}

function walkRedirected(
  node: SyntaxNode,
  cwd: string | undefined,
  pipe: PipeContext,
  depth: number,
  isNested: boolean,
  state: AnalysisState,
): { nextCwd: string | undefined; outPipe: PipeContext } {
  const body = node.childForFieldName("body");
  const redirects = extractRedirects(node.namedChildren.filter((c) => REDIRECT_NODES.has(c.type)));
  if (body?.type === "command") {
    return analyzeCommandNode(body, redirects, cwd, pipe, depth, isNested, state);
  }
  for (const r of redirects) {
    if (!WRITE_REDIRECT_OPS.has(r.op) || !r.target) continue;
    if (isBlockDevice(r.target)) addUnique(state.critical, "writes directly to a block device");
  }
  if (body) {
    const nextCwd = walkNode(body, redirects, cwd, pipe, depth, isNested, state);
    return { nextCwd, outPipe: {} };
  }
  return { nextCwd: cwd, outPipe: {} };
}

function analyzeSubtree(command: string, cwd: string | undefined, depth: number, state: AnalysisState): void {
  const tree = parseShell(command);
  try {
    walkNode(tree.rootNode, [], cwd, {}, depth, depth > 0, state);
    if (tree.rootNode.hasError) lexicalCriticalCheck(command, state.critical);
  } finally {
    tree.delete();
  }
}

/** Analyze a shell command string into Layer 1A critical guards, Layer 1B parts with allowlist flags, and nested texts. */
export function analyzeCommand(command: string, env: ShellEnv): CommandAnalysis {
  const resolveFn = env.resolvePath ?? ((p: string) => p);
  const state: AnalysisState = {
    env,
    safeDirs: buildSafeDirs(env),
    resolveFn,
    critical: [],
    parts: [],
    nested: [],
  };
  analyzeSubtree(command, env.workspace, 0, state);
  return {
    critical: state.critical,
    parts: state.parts,
    nested: state.nested,
  };
}
