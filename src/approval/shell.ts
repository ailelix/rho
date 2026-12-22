/**
 * Shell command analysis for approval: splits a command into parts, strips
 * wrappers, and flags dangerous patterns and hard limits. Pure; no I/O.
 */

import { posix } from "node:path";
import { parseShell, type SyntaxNode } from "./parser.ts";

/** What the analysis needs to know about the machine rho runs on. */
export interface ShellEnv {
  home: string;
  protectedFiles: readonly string[];
  rhoPid: number;
  /** The directory relative paths resolve against; without it a relative operand is not resolved. */
  workspace?: string;
  /** rho's data dir: with the workspace, a working tree that is never "rho's config", even inside the config dir (the portable layout). */
  dataDir?: string;
  /** The agent dir (writes under it outside skills/, mcp.json, and valid memory files ask). */
  agentDir?: string;
  /** Paths under the agent dir exempt from its always-ask (the memory files). */
  agentExempt?: readonly string[];
  /** pi's credential stores (`<agentDir>/auth.json`, its MCP OAuth tokens in `<agentDir>/mcp-auth.json`): a read asks. */
  credentialFiles?: readonly string[];
  /** The owner's own `XDG_DATA_HOME`, `XDG_CONFIG_HOME` and `RHO_CONFIG` in rho's process, when set: the variables that name rho's roots. */
  ownerVars?: Readonly<Record<string, string>>;
  /** Scratch directories (`/tmp` and `$TMPDIR` when set, already resolved): work there is not a risk reason by itself. */
  scratchDirs?: readonly string[];
  /** `$TMPDIR`'s value, so an operand written as `$TMPDIR/…` can be resolved like the shell would. */
  tmpDir?: string;
  /** Resolves a path through symlinks and `..` for path checks; identity when absent (keeps the analysis pure). */
  resolvePath?: (path: string) => string;
}

export interface CommandPart {
  /** The part with wrappers stripped and whitespace collapsed. */
  text: string;
  reasons: string[];
  /** True when the part contains `$(…)`, a backtick, `<(…)` or `>(…)`. */
  substitution: boolean;
}

export interface CommandAnalysis {
  /** Hard limits: the command never runs. */
  never: string[];
  /** Hard limits: the owner is always asked. */
  alwaysAsk: string[];
  parts: CommandPart[];
  /**
   * The commands inside substitutions, `sh -c` bodies, `if`/`while`/`for`/`case` bodies, `xargs` and awk pipes/system(), wrappers
   * stripped: extra parts for deny and ask rules.
   */
  nested: string[];
  /** True when tree-sitter reported any syntax error on the command. */
  parseError: boolean;
}

interface RawPart {
  text: string;
  /** The separator in front of this part ("" for the first). */
  sep: string;
  /** A line of a heredoc's body: the index of the part whose `<<` it feeds. */
  body?: number;
  /** True when the AST node holds `$(…)`, a backtick, `<(…)` or `>(…)`. */
  substitution?: boolean;
}

const ENV_WRAPPERS = new Set(["sudo", "doas", "env", "timeout", "nice", "ionice", "stdbuf", "time", "exec", "nohup", "command", "builtin"]);

/** Strip wrapper commands and option values at the front of `words`, returning the effective `[verbIndex, verb]`. */
function effectiveVerb(words: string[]): { vi: number; verb: string } {
  const vi = verbIndex(words);
  const verbWord = words[vi] ?? "";
  return { vi, verb: posix.basename(verbWord) };
}

/** Extract string literals or shell commands passed to awk `system(...)`, `print | "cmd"` and `"cmd" | getline`. */
function extractAwkCommands(program: string): { commands: string[]; executes: boolean } {
  const commands: string[] = [];
  let executes = false;
  let lastString: string | null = null;
  let regexAllowed = true;
  const skipWs = (i: number) => {
    while (i < program.length && /\s/.test(program[i] as string)) i++;
    return i;
  };
  const readDoubleString = (start: number): { value: string; next: number } => {
    let val = "";
    let i = start + 1;
    for (; i < program.length; i++) {
      const ch = program[i] as string;
      if (ch === "\\" && i + 1 < program.length) {
        const n = program[++i] as string;
        val += n === "n" ? "\n" : n === "t" ? "\t" : n;
      } else if (ch === '"') {
        return { value: val, next: i + 1 };
      } else {
        val += ch;
      }
    }
    return { value: val, next: i };
  };
  for (let i = 0; i < program.length; ) {
    const c = program[i] as string;
    if (/\s/.test(c)) { i++; continue; }
    if (c === "#") {
      while (i < program.length && program[i] !== "\n") i++;
      continue;
    }
    if (c === '"') {
      const s = readDoubleString(i);
      lastString = s.value;
      regexAllowed = false;
      i = s.next;
      continue;
    }
    if (c === "/" && regexAllowed) {
      i++;
      while (i < program.length) {
        if (program[i] === "\\") { i += 2; continue; }
        if (program[i] === "/") { i++; break; }
        i++;
      }
      regexAllowed = false;
      lastString = null;
      continue;
    }
    if (c === "|") {
      if (program[i + 1] === "|") {
        i += 2;
        regexAllowed = true;
        lastString = null;
        continue;
      }
      executes = true;
      const prevStr = lastString;
      lastString = null;
      i += program[i + 1] === "&" ? 2 : 1;
      const j = skipWs(i);
      if (program[j] === '"') {
        const rhs = readDoubleString(j);
        if (rhs.value.trim()) commands.push(rhs.value.trim());
        i = rhs.next;
        regexAllowed = false;
        continue;
      }
      if (prevStr && /^getline(?![A-Za-z0-9_])/.test(program.slice(j))) {
        if (prevStr.trim()) commands.push(prevStr.trim());
      }
      regexAllowed = true;
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      let end = i + 1;
      while (end < program.length && /[A-Za-z0-9_]/.test(program[end] as string)) end++;
      const ident = program.slice(i, end);
      const after = skipWs(end);
      if (ident === "system" && program[after] === "(") {
        executes = true;
        const innerStart = skipWs(after + 1);
        if (program[innerStart] === '"') {
          const arg = readDoubleString(innerStart);
          let tail = arg.next;
          let full = arg.value;
          // Adjacent string literals in awk concatenate: system("rm " "-rf /")
          while (true) {
            const ws = skipWs(tail);
            if (program[ws] !== '"') { tail = ws; break; }
            const more = readDoubleString(ws);
            full += more.value;
            tail = more.next;
          }
          if (program[tail] === ")" && full.trim()) commands.push(full.trim());
        }
        lastString = null;
        regexAllowed = true;
        i = after + 1;
        continue;
      }
      regexAllowed = ident === "print" || ident === "printf" || ident === "return" || ident === "if" || ident === "while";
      lastString = null;
      i = end;
      continue;
    }
    if (/[0-9]/.test(c) || c === ")" || c === "]") {
      regexAllowed = false;
      lastString = null;
    } else if (";{}([,=!~+-*%^<>?:&".includes(c)) {
      regexAllowed = true;
      if (c !== ")") lastString = null;
    }
    i++;
  }
  return { commands, executes };
}

/** Whether `line` looks like a command-bearing line extracted via AST or lexical fallback. */
const HEREDOC_OP = /^<<-?/;

const SEPARATOR_TOKENS = new Set([";", ";;", ";&", ";;&", "&", "&&", "||", "|", "|&", "\n"]);
const FLOW_CONTAINERS = new Set([
  "compound_statement",
  "subshell",
  "do_group",
  "if_statement",
  "elif_clause",
  "else_clause",
  "while_statement",
  "for_statement",
  "c_style_for_statement",
  "case_statement",
  "case_item",
  "function_definition",
  "negated_command",
  "variable_assignments",
]);
const STRUCTURAL_KEYWORDS = new Set([
  "if", "then", "elif", "else", "fi", "for", "in", "do", "done", "while", "until",
  "case", "esac", "function", "{", "}", "(", ")", "((", "))", ";;", ";&", ";;&", "!", "comment",
]);
const SIMPLE_STATEMENTS = new Set(["command", "test_command", "declaration_command", "unset_command", "variable_assignment"]);
const SUBSTITUTION_NODES = new Set(["command_substitution", "process_substitution"]);

function hasSubstitutionNode(node: SyntaxNode): boolean {
  if (SUBSTITUTION_NODES.has(node.type)) return true;
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (child && hasSubstitutionNode(child)) return true;
  }
  return false;
}

/** Walk a parsed bash syntax tree into top-level `RawPart[]` and AST nodes for nested inspection. */
function scanAst(command: string): { parts: RawPart[]; parseError: boolean; nodes: { partIdx: number; node: SyntaxNode }[] } {
  const tree = parseShell(command);
  try {
    const parseError = tree.rootNode.hasError;
    const out: RawPart[] = [];
    const nodes: { partIdx: number; node: SyntaxNode }[] = [];
    let sep = "";
    const pushPart = (text: string, node?: SyntaxNode, customSep?: string, body?: number) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      const idx = out.length;
      out.push({ text: trimmed, sep: customSep ?? sep, ...(body !== undefined ? { body } : {}), substitution: node ? hasSubstitutionNode(node) : false });
      if (node) nodes.push({ partIdx: idx, node });
      if (customSep === undefined) sep = "";
    };
    const emitLines = (bodyText: string, stripTabs: boolean, owner: number) => {
      const lines = bodyText.split("\n");
      for (let li = 0; li < lines.length; li++) {
        let line = lines[li] as string;
        if (stripTabs) line = line.replace(/^\t+/, "");
        if (!line.trim()) continue;
        // Recursive parse treats each non-empty heredoc body line as commands feeding `owner`.
        // Data lines with unmatched quotes (e.g. `it's`) stay intact as a single part instead of splitting at ERROR.
        const sub = scanAst(line);
        if (sub.parseError && sub.parts.length <= 1) {
          out.push({ text: line.trim(), sep: "\n", body: owner, substitution: /\$\(|`|[<>]\(/.test(line) });
        } else {
          sub.parts.forEach((p, k) => {
            const idx = out.length;
            out.push({ text: p.text, sep: k === 0 ? "\n" : p.sep, body: owner, substitution: p.substitution });
            for (const sn of sub.nodes) if (sn.partIdx === k) nodes.push({ partIdx: idx, node: sn.node });
          });
        }
      }
    };
    const walk = (node: SyntaxNode) => {
      if (node.isMissing) return;
      if (node.type === "comment") return;
      if (SEPARATOR_TOKENS.has(node.type) || (!node.isNamed && SEPARATOR_TOKENS.has(node.text))) {
        sep = node.text === ";;" ? ";" : node.text;
        return;
      }
      if (STRUCTURAL_KEYWORDS.has(node.type) || (!node.isNamed && STRUCTURAL_KEYWORDS.has(node.text))) {
        return;
      }
      if (SIMPLE_STATEMENTS.has(node.type)) {
        pushPart(node.text, node);
        return;
      }
      if (node.type === "redirected_statement") {
        const body = node.child(0);
        const heredocs: SyntaxNode[] = [];
        const fileRedirects: SyntaxNode[] = [];
        for (let i = 1; i < node.childCount; i++) {
          const c = node.child(i);
          if (!c) continue;
          if (c.type === "heredoc_redirect") heredocs.push(c);
          else if (c.type === "file_redirect" || c.type === "herestring_redirect") fileRedirects.push(c);
        }
        if (heredocs.length === 0) {
          if (body && SIMPLE_STATEMENTS.has(body.type)) {
            pushPart(node.text, node);
          } else if (body) {
            const before = out.length;
            walk(body);
            if (fileRedirects.length > 0 && out.length > before) {
              const last = out[out.length - 1] as RawPart;
              last.text = `${last.text} ${fileRedirects.map((r) => r.text).join(" ")}`.trim();
              nodes.push({ partIdx: out.length - 1, node });
            }
          }
          return;
        }
        // Header spans the body command + redirects up to the heredoc delimiter (`heredoc_start`), before any inline tail or body.
        const firstHeredoc = heredocs[0] as SyntaxNode;
        let headerEnd = firstHeredoc.startIndex;
        const tailChildren: SyntaxNode[] = [];
        let seenBody = false;
        for (let i = 0; i < firstHeredoc.childCount; i++) {
          const c = firstHeredoc.child(i);
          if (!c) continue;
          if (c.type === "heredoc_body" || c.type === "heredoc_end") { seenBody = true; continue; }
          if (c.type === "heredoc_start") { headerEnd = c.endIndex; continue; }
          if (!c.isNamed && HEREDOC_OP.test(c.text)) { headerEnd = c.endIndex; continue; }
          if (!seenBody) tailChildren.push(c);
        }
        let owner = -1;
        if (body && SIMPLE_STATEMENTS.has(body.type)) {
          owner = out.length;
          pushPart(command.slice(node.startIndex, headerEnd), body);
        } else if (body) {
          walk(body);
          owner = out.length - 1;
          if (owner >= 0) {
            const suffix = command.slice(body.endIndex, headerEnd).trim();
            if (suffix) out[owner]!.text = `${out[owner]!.text} ${suffix}`.trim();
          }
        }
        if (owner < 0) owner = Math.max(0, out.length - 1);
        for (const tc of tailChildren) walk(tc);
        for (const h of heredocs) {
          const stripTabs = h.child(0)?.text === "<<-";
          let hasEnd = false;
          let bodyNode: SyntaxNode | null = null;
          for (let i = 0; i < h.childCount; i++) {
            const c = h.child(i);
            if (c?.type === "heredoc_body") bodyNode = c;
            if (c?.type === "heredoc_end") hasEnd = true;
          }
          if (bodyNode) {
            let txt = bodyNode.text;
            if (hasEnd) txt = txt.replace(/\n[^\n]*$/, "");
            emitLines(txt, stripTabs, owner);
          }
        }
        return;
      }
      // `for x in W…` and `select x in W…`: each word is what `$x` will hold, so it becomes an `x=W` part, which the
      // assignment and `$x` tracking then follow. Left as header leaves, the words were never looked at.
      if (node.type === "for_statement") {
        let variable: string | undefined;
        let inList = false;
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (!c) continue;
          if (c.type === "variable_name" && variable === undefined) { variable = c.text; continue; }
          if (!c.isNamed && c.text === "in") { inList = true; continue; }
          if (c.type === "do_group" || c.type === "compound_statement") { inList = false; walk(c); continue; }
          if (inList && c.isNamed && c.type !== "comment" && variable !== undefined) {
            pushPart(`${variable}=${c.text}`, c, ";");
            continue;
          }
          walk(c);
        }
        return;
      }
      if (node.type === "program" || node.type === "list" || node.type === "pipeline" || FLOW_CONTAINERS.has(node.type)) {
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c) walk(c);
        }
        return;
      }
      if (node.type === "ERROR") {
        // An ERROR node can contain valid recovered commands or raw command fragments.
        let hasChildStmt = false;
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c && (SIMPLE_STATEMENTS.has(c.type) || FLOW_CONTAINERS.has(c.type) || c.type === "list" || c.type === "pipeline" || c.type === "redirected_statement")) {
            hasChildStmt = true;
            break;
          }
        }
        if (hasChildStmt) {
          for (let i = 0; i < node.childCount; i++) {
            const c = node.child(i);
            if (c) walk(c);
          }
        } else {
          const txt = node.text.trim();
          if (txt && out.length > 0 && sep === "" && !SEPARATOR_TOKENS.has(txt)) {
            out[out.length - 1]!.text = `${out[out.length - 1]!.text} ${txt}`.trim();
          } else {
            pushPart(txt, node);
          }
        }
        return;
      }
      // Fallback for non-structural leaves inside compound headers (e.g. `for x in $(...)`).
      if (hasSubstitutionNode(node)) {
        for (let i = 0; i < node.childCount; i++) {
          const c = node.child(i);
          if (c && hasSubstitutionNode(c)) pushPart(c.text, c);
        }
      }
    };
    walk(tree.rootNode);
    return { parts: out, parseError, nodes };
  } finally {
    tree.delete();
  }
}

/** Split a command on unquoted `&&`, `||`, `;`, `|`, `|&`, `&` and newlines using the bash parse tree. */
export function splitCommand(command: string): string[] {
  return scanAst(command).parts.map((p) => p.text);
}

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

/** Strip leading wrappers (assignments, timeout, nice, nohup, time, env, stdbuf, ionice); also collapses whitespace and trims. `sudo` is kept. */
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
const COMMAND_PREFIXES: RegExp[] = [SUDO, /^(?:command|exec|builtin)(?:\s+-\S+)*\s+/, /^\\/, /^[({!]+\s*/, /^\/(?:[^\s/]*\/)*(?=[^\s/]+(?:\s|$))/];

/**
 * A part as the owner's deny and ask rules should see it: wrappers, `sudo [-u x]`, `command`, `exec`,
 * `builtin`, a leading backslash or subshell paren and an absolute binary path (`/usr/bin/curl` is `curl`)
 * removed. Allow rules never use this; it only widens what a deny or ask rule catches.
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

// --- Normalisation: the text as the shell would see it, for the hard limits -------------------------------

/** Quoted glob and redirection characters, as `canonical` marks them: private-use stand-ins that match no glob or operator pattern. */
const LITERALS = new Map([["*", "\uE000"], ["?", "\uE001"], ["[", "\uE002"], ["{", "\uE003"], [">", "\uE004"], ["<", "\uE005"]]);
const UNLITERALS = new Map([...LITERALS].map(([k, v]) => [v, k]));
/** Unmarks quoted globs AND quoted redirections (used for script runners). */
const unmark = (text: string): string => text.replace(/[\uE000-\uE005]/g, (c) => UNLITERALS.get(c) as string);
/** Unmarks only quoted globs (`*`, `?`, `[`, `{`), keeping quoted `>` and `<` literal so strings are never misread as shell redirections. */
const unmarkGlobs = (text: string): string => text.replace(/[\uE000-\uE003]/g, (c) => UNLITERALS.get(c) as string);
const GT = "\uE004";

/** What `canonical` expands: the home directory, and rho's agent dir for the agent-dir variables rho sets. */
type Expand = Pick<ShellEnv, "home" | "agentDir" | "ownerVars">;

/**
 * Matches `${HOME...}` parameter expansions at the start of `rest`:
 * - `exact: true` when the expansion always evaluates to `home` (e.g. `${HOME}`, `${HOME:-...}`, `${HOME%/}`).
 * - `exact: false` for other `${HOME...}` forms (e.g. `${HOME:0:5}`, `${HOME%/*}`, `${HOME/a/b}`, `${HOME:+...}`).
 */
function matchHomeBraced(rest: string): { len: number; exact: boolean } | null {
  if (!rest.startsWith("${HOME")) return null;
  const afterName = rest[6];
  if (afterName === undefined) return null;
  // `${HOME_FOO}` is a different variable.
  if (/[A-Za-z0-9_]/.test(afterName)) return null;
  let depth = 1;
  let q: string | null = null;
  let end = -1;
  for (let i = 2; i < rest.length; i++) {
    const c = rest[i] as string;
    if (c === "\\" && q !== "'") { i++; continue; }
    if (q) { if (c === q) q = null; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) { end = i; break; }
  }
  if (end < 0) return null;
  const inner = rest.slice(6, end);
  const exact =
    inner === ""
    || /^:?[-=?]/.test(inner)
    || /^(?:##?|%%?)\/?$/.test(inner);
  return { len: end + 1, exact };
}

/** Replaces `$HOME` and `${HOME...}` forms in `word` with `home` (or `**` for non-exact forms when `wildcardNonExact` is true). */
function replaceHomeVars(word: string, home: string, wildcardNonExact = false): string {
  if (home === "") return word;
  let out = "";
  for (let i = 0; i < word.length; i++) {
    if (word[i] === "$") {
      const rest = word.slice(i);
      const braced = matchHomeBraced(rest);
      if (braced) {
        out += braced.exact || !wildcardNonExact ? home : "**";
        i += braced.len - 1;
        continue;
      }
      const plain = /^\$HOME(?![A-Za-z0-9_])/.exec(rest);
      if (plain) {
        out += home;
        i += plain[0].length - 1;
        continue;
      }
    }
    out += word[i];
  }
  return out;
}
/** The owner-set variables rho expands: those that name its data, config and config-file roots. */
const OWNER_VAR = /^\$\{(XDG_DATA_HOME|XDG_CONFIG_HOME|RHO_CONFIG)\}|^\$(XDG_DATA_HOME|XDG_CONFIG_HOME|RHO_CONFIG)(?![A-Za-z0-9_])/;
const OWNER_VARS = new RegExp(OWNER_VAR.source.replace(/\^/g, ""), "g");

/** `$PI_CODING_AGENT_DIR`, `${RHO_CODING_AGENT_DIR}` and the like at the start of `rest`. */
const AGENT_DIR_VAR = /^\$\{(?:PI|RHO)_CODING_AGENT_DIR\}|^\$(?:PI|RHO)_CODING_AGENT_DIR(?![A-Za-z0-9_])/;
const AGENT_DIR_VARS = /\$\{(?:PI|RHO)_CODING_AGENT_DIR\}|\$(?:PI|RHO)_CODING_AGENT_DIR(?![A-Za-z0-9_])/g;

/**
 * Drops quotes and backslashes, expands `$HOME`, `${HOME}` and `~`/`~user` to the home directory and
 * `$PI_CODING_AGENT_DIR`/`$RHO_CODING_AGENT_DIR` (braced too) to the agent dir, turns an unquoted `$IFS` into a
 * space, and collapses `//` and `/./`. Lexical only; it can never be complete (ADR 0002).
 */
const ANSI_C_SIMPLE: Readonly<Record<string, string>> = {
  a: "\x07", b: "\b", e: "\x1b", E: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", "'": "'", '"': '"', "?": "?",
};

/**
 * The body of a bash `$'…'` string starting at `from` (just past the opening quote), decoded, and the index of its
 * closing quote (or the last index, when unclosed): `\xHH`, `\NNN` octal, `\uHHHH`, `\UHHHHHHHH`, `\cX` and the
 * single-letter escapes.
 */
function decodeAnsiC(text: string, from: number): { text: string; end: number } {
  let out = "";
  let i = from;
  for (; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "'") return { text: out, end: i };
    if (c !== "\\" || i + 1 >= text.length) { out += c; continue; }
    const n = text[i + 1] as string;
    const rest = text.slice(i + 2);
    let m: RegExpExecArray | null;
    if (ANSI_C_SIMPLE[n] !== undefined) { out += ANSI_C_SIMPLE[n]; i += 1; continue; }
    if (n === "x" && (m = /^[0-9A-Fa-f]{1,2}/.exec(rest))) { out += String.fromCharCode(parseInt(m[0], 16)); i += 1 + m[0].length; continue; }
    if (n === "u" && (m = /^[0-9A-Fa-f]{1,4}/.exec(rest))) { out += String.fromCodePoint(parseInt(m[0], 16)); i += 1 + m[0].length; continue; }
    if (n === "U" && (m = /^[0-9A-Fa-f]{1,8}/.exec(rest))) {
      const cp = parseInt(m[0], 16);
      out += cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
      i += 1 + m[0].length;
      continue;
    }
    if (n === "c" && rest.length > 0) { out += String.fromCharCode(rest.charCodeAt(0) & 0x1f); i += 2; continue; }
    if ((m = /^[0-7]{1,3}/.exec(text.slice(i + 1)))) { out += String.fromCharCode(parseInt(m[0], 8) & 0xff); i += m[0].length; continue; }
    out += c + n;
    i += 1;
  }
  return { text: out, end: text.length - 1 };
}

function canonical(text: string, x: Expand, mark = false): string {
  const home = x.home;
  // With `mark`, a glob character or redirection operator that is quoted or escaped is replaced by a private-use
  // stand-in: in a shell it is literal there. `unmark` turns them back for commands that glob or parse them themselves.
  const lit = (ch: string) => (mark ? (LITERALS.get(ch) ?? ch) : ch);
  let out = "";
  let q: string | null = null;
  const atWordStart = () => out === "" || /[\s=:(<>|;&`]$/.test(out);
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (q === "'") {
      if (c === "'") q = null;
      else out += lit(c);
      continue;
    }
    if (c === "\\") {
      const n = text[i + 1];
      if (n !== undefined && n !== "\n") out += lit(n);
      if (n !== undefined) i++;
      continue;
    }
    if (c === "'" && q === null) {
      q = "'";
      continue;
    }
    if (c === '"') {
      q = q === '"' ? null : '"';
      continue;
    }
    // `$'…'` is decoded as bash does (`\x2f` is `/`), and the `$` of `$"…"` is dropped: otherwise an escaped
    // spelling of a protected path never matches it.
    if (c === "$" && q === null && text[i + 1] === "'") {
      const d = decodeAnsiC(text, i + 2);
      for (const ch of d.text) out += lit(ch);
      i = d.end;
      continue;
    }
    if (c === "$" && q === null && text[i + 1] === '"') continue;
    if (c === "$") {
      const rest = text.slice(i);
      const hb = home === "" ? null : matchHomeBraced(rest);
      if (hb) {
        out += home;
        i += hb.len - 1;
        continue;
      }
      const h = home === "" ? null : /^\$HOME(?![A-Za-z0-9_])/.exec(rest);
      if (h) {
        out += home;
        i += h[0].length - 1;
        continue;
      }
      const a = x.agentDir === undefined ? null : AGENT_DIR_VAR.exec(rest);
      if (a) {
        out += x.agentDir;
        i += a[0].length - 1;
        continue;
      }
      const o = x.ownerVars === undefined ? null : OWNER_VAR.exec(rest);
      const ov = o === null ? undefined : x.ownerVars![(o[1] ?? o[2])!];
      if (o !== null && ov !== undefined) {
        out += ov;
        i += o[0].length - 1;
        continue;
      }
      const f = q === null ? /^\$\{IFS\}|^\$IFS(?![A-Za-z0-9_])/.exec(rest) : null;
      if (f) {
        out += " ";
        i += f[0].length - 1;
        continue;
      }
    }
    if (c === "~" && q === null && home !== "" && atWordStart()) {
      const m = /^~[A-Za-z0-9_.-]*(?=\/|\s|$|[;|&)`])/.exec(text.slice(i));
      if (m) {
        out += home;
        i += m[0].length - 1;
        continue;
      }
    }
    out += q === null ? c : lit(c);
  }
  return out.replace(/\/{2,}/g, "/").replace(/\/(?:\.\/)+/g, "/");
}

/** The words of `text` with quotes removed; no expansion. With `splitRedirs`, unquoted redirection operators are separate tokens. */
function shellWords(text: string, splitRedirs = false): string[] {
  const words: string[] = [];
  let cur = "";
  let has = false;
  let q: string | null = null;
  const flush = () => {
    if (has) words.push(cur);
    cur = "";
    has = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\\" && q !== "'") {
      cur += text[i + 1] ?? "";
      has = true;
      i++;
    } else if (q) {
      if (c === q) q = null;
      else cur += c;
    } else if (c === "'" || c === '"') {
      q = c;
      has = true;
    } else if (/\s/.test(c)) {
      flush();
    } else if (splitRedirs && (c === ">" || c === "<")) {
      if (has && /^(?:\d+|&)$/.test(cur)) {
        // Keep leading fd/ampersand attached to the operator (`2>`, `&>`).
      } else {
        flush();
      }
      cur += c;
      if (text[i + 1] === c) {
        cur += text[++i];
        if (c === "<" && text[i + 1] === "<") cur += text[++i];
      } else if (c === ">" && text[i + 1] === "|") {
        cur += text[++i];
      }
      has = true;
      flush();
    } else {
      cur += c;
      has = true;
    }
  }
  flush();
  return words;
}

/** The index of the parenthesis closing the one at `open`, quote-aware; `text.length` when unclosed. */
function matchParen(text: string, open: number): number {
  let depth = 0;
  let q: string | null = null;
  for (let i = open; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\\" && q !== "'") i++;
    else if (q) {
      if (c === q) q = null;
    } else if (c === "'" || c === '"') q = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
  }
  return text.length;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "ash", "fish", "mksh"]);

/** Literal shell-unquoted string text of a single bash word/string node, or best-effort raw text with outer quotes dropped. */
function unquoteBashToken(text: string): string {
  const words = shellWords(text);
  return words.length === 1 ? (words[0] as string) : text;
}

/** Command arguments inside `command` node after skipping leading assignments, redirections, wrappers and wrapper flags. */
function astCommandWords(cmdNode: SyntaxNode): string[] {
  const words: string[] = [];
  for (let i = 0; i < cmdNode.childCount; i++) {
    const c = cmdNode.child(i);
    if (!c) continue;
    if (c.type === "variable_assignment" || c.type === "file_redirect" || c.type === "heredoc_redirect" || c.type === "herestring_redirect") continue;
    if (c.type === "command_name") words.push(c.text);
    else words.push(c.text);
  }
  return words;
}

/** Nested bodies extracted from AST `command_substitution`, `process_substitution`, `SHELLS -c`, `eval`, `find -exec` and `awk`. */
function nestedBodies(text: string): string[] {
  const out: string[] = [];
  const tree = parseShell(text);
  try {
    const visit = (node: SyntaxNode) => {
      if (node.type === "command_substitution") {
        const inner = node.text.startsWith("$(") ? node.text.slice(2, node.text.endsWith(")") ? -1 : undefined) : node.text.slice(1, node.text.endsWith("`") ? -1 : undefined);
        if (inner.trim()) out.push(inner);
        return; // inner substitutions are visited when nestedParts recurses
      }
      if (node.type === "process_substitution") {
        const inner = node.text.slice(2, node.text.endsWith(")") ? -1 : undefined);
        if (inner.trim()) out.push(inner);
        return;
      }
      if (node.type === "command") {
        const rawWords = astCommandWords(node);
        const { vi, verb } = effectiveVerb(rawWords);
        const args = rawWords.slice(vi + 1);
        if (verb === "eval") {
          const joined = args.map(unquoteBashToken).join(" ").trim();
          if (joined) out.push(joined);
        } else if (SHELLS.has(verb)) {
          for (let j = 0; j < args.length; j++) {
            const w = unquoteBashToken(args[j] as string);
            if (!w.startsWith("-") && !(w.startsWith("+") && w.length > 1)) break;
            if (w === "--") break;
            if (w === "-o" || w === "-O" || w === "+o" || w === "+O") { j++; continue; }
            if (w === "--command") {
              const script = args[j + 1];
              if (script !== undefined) out.push(unquoteBashToken(script));
              break;
            }
            if (w.startsWith("--command=")) {
              out.push(w.slice("--command=".length));
              break;
            }
            if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(w)) {
              const script = args[j + 1];
              if (script !== undefined) out.push(unquoteBashToken(script));
              break;
            }
          }
        } else if (verb === "xargs") {
          let j = 0;
          while (j < args.length) {
            const w = unquoteBashToken(args[j] as string);
            if (!w.startsWith("-")) break;
            if (w === "--") { j++; break; }
            j += XARGS_VALUE_OPTIONS.has(w) ? 2 : 1;
          }
          if (j < args.length) out.push(args.slice(j).join(" "));
        } else if (verb === "find") {
          for (let j = 0; j < args.length; j++) {
            const w = unquoteBashToken(args[j] as string);
            if (/^-(?:exec|execdir|ok|okdir)$/.test(w)) {
              const cmdTokens: string[] = [];
              for (let k = j + 1; k < args.length; k++) {
                const tok = unquoteBashToken(args[k] as string);
                if (tok === ";" || tok === "+") { j = k; break; }
                cmdTokens.push(args[k] as string);
                j = k;
              }
              if (cmdTokens.length > 0) out.push(cmdTokens.join(" "));
            }
          }
        } else if (verb === "awk" || verb === "gawk" || verb === "mawk") {
          const prog = awkProgramText(rawWords, vi);
          if (prog !== undefined) out.push(...extractAwkCommands(prog).commands);
        }
      }
      for (let i = 0; i < node.childCount; i++) {
        const c = node.child(i);
        if (c) visit(c);
      }
    };
    visit(tree.rootNode);
  } finally {
    tree.delete();
  }
  return out;
}

/** Return the inline awk program string from a command's words if one is present (not `-f`). */
function awkProgramText(words: readonly string[], vi: number): string | undefined {
  let usesFile = false;
  let expectVal = false;
  for (let i = vi + 1; i < words.length; i++) {
    const raw = words[i] as string;
    const w = unquoteBashToken(raw);
    if (expectVal) { expectVal = false; continue; }
    if (w === "--") {
      const next = words[i + 1];
      return usesFile || next === undefined ? undefined : unquoteBashToken(next);
    }
    if (w.startsWith("-") && w !== "-") {
      if (w === "-f" || w === "--file" || w.startsWith("--file=") || w.startsWith("-f")) usesFile = true;
      if (["-F", "-v", "-f", "-i", "-E", "-W", "--field-separator", "--assign", "--file", "--include", "--exec"].includes(w)) expectVal = true;
      continue;
    }
    return usesFile ? undefined : w;
  }
  return undefined;
}

/** Return whether an awk part runs `system(...)` or a command pipe `|`. */
function awkPartExecutes(text: string): boolean {
  const words = shellWords(text);
  const { vi, verb } = effectiveVerb(words);
  if (verb !== "awk" && verb !== "gawk" && verb !== "mawk") return false;
  const prog = awkProgramText(words, vi);
  return prog !== undefined && extractAwkCommands(prog).executes;
}

/** Parse sed arguments into `{ inPlace, scripts, scriptFiles, files }`; handles `-e`, `-f`, `-i`, clusters, and first positional script. */
function analyzeSedArgs(words: readonly string[], vi: number): { inPlace: boolean; scripts: string[]; scriptFiles: string[]; files: string[] } {
  let inPlace = false;
  let hasExplicitScript = false;
  let dashdash = false;
  const scripts: string[] = [];
  const scriptFiles: string[] = [];
  const positionals: string[] = [];
  for (let i = vi + 1; i < words.length; i++) {
    const w = unquoteBashToken(words[i] as string);
    if (dashdash) { positionals.push(w); continue; }
    if (w === "--") { dashdash = true; continue; }
    if (w === "-e" || w === "--expression") {
      hasExplicitScript = true;
      const next = words[++i];
      if (next !== undefined) scripts.push(unquoteBashToken(next));
      continue;
    }
    if (w.startsWith("--expression=")) {
      hasExplicitScript = true;
      scripts.push(w.slice("--expression=".length));
      continue;
    }
    if (w === "-f" || w === "--file") {
      hasExplicitScript = true;
      const next = words[++i];
      if (next !== undefined) scriptFiles.push(unquoteBashToken(next));
      continue;
    }
    if (w.startsWith("--file=")) {
      hasExplicitScript = true;
      scriptFiles.push(w.slice("--file=".length));
      continue;
    }
    if (w === "-l" || w === "--line-length") { i++; continue; }
    if (w.startsWith("--")) {
      if (w.startsWith("--in-place")) inPlace = true;
      continue;
    }
    if (w.startsWith("-") && w !== "-") {
      const body = w.slice(1);
      for (let c = 0; c < body.length; c++) {
        const ch = body[c] as string;
        if (ch === "i") { inPlace = true; break; } // remaining chars in `-i.bak` are backup suffix
        if (ch === "e") {
          hasExplicitScript = true;
          if (c + 1 < body.length) scripts.push(body.slice(c + 1));
          else if (words[i + 1] !== undefined) scripts.push(unquoteBashToken(words[++i] as string));
          break;
        }
        if (ch === "f") {
          hasExplicitScript = true;
          if (c + 1 < body.length) scriptFiles.push(body.slice(c + 1));
          else if (words[i + 1] !== undefined) scriptFiles.push(unquoteBashToken(words[++i] as string));
          break;
        }
        if (ch === "l") {
          if (c + 1 >= body.length) i++;
          break;
        }
      }
      continue;
    }
    positionals.push(w);
  }
  if (!hasExplicitScript && positionals.length > 0) {
    scripts.push(positionals.shift() as string);
  }
  return { inPlace, scripts, scriptFiles, files: positionals };
}

/**
 * Parses a sed script to extract file operands read by `r`/`R` and written by `w`/`W`/`s///w`,
 * handling addresses, ranges, `!` negation, no-space forms, and `s`/`y`/`i`/`a`/`c` boundaries.
 */
function parseSedScript(script: string): { reads: string[]; writes: string[] } {
  const reads: string[] = [];
  const writes: string[] = [];
  let i = 0;
  const n = script.length;

  const skipSpaces = () => {
    while (i < n && (script[i] === " " || script[i] === "\t")) i++;
  };

  const skipAddress = (): boolean => {
    skipSpaces();
    if (i >= n) return false;
    const ch = script[i]!;
    if (ch >= "0" && ch <= "9") {
      while (i < n && script[i]! >= "0" && script[i]! <= "9") i++;
      if (script[i] === "~") {
        i++;
        while (i < n && script[i]! >= "0" && script[i]! <= "9") i++;
      }
      return true;
    }
    if (ch === "$") { i++; return true; }
    if (ch === "+" || ch === "~") {
      i++;
      while (i < n && script[i]! >= "0" && script[i]! <= "9") i++;
      return true;
    }
    if (ch === "/" || (ch === "\\" && i + 1 < n && script[i + 1] !== "\n")) {
      const delim = ch === "\\" ? script[++i]! : "/";
      i++;
      let inClass = false;
      while (i < n) {
        const c = script[i]!;
        if (c === "\n") break;
        if (c === "\\") { i += 2; continue; }
        if (c === "[" && !inClass) { inClass = true; i++; continue; }
        if (c === "]" && inClass) { inClass = false; i++; continue; }
        if (c === delim && !inClass) { i++; break; }
        i++;
      }
      while (i < n && (script[i] === "I" || script[i] === "M")) i++;
      return true;
    }
    return false;
  };

  const readFilename = (): string => {
    skipSpaces();
    const start = i;
    while (i < n && script[i] !== "\n" && script[i] !== "\r" && script[i] !== ";" && script[i] !== "}") {
      i++;
    }
    return script.slice(start, i).trim();
  };

  const skipDelimitedPattern = (delim: string, allowClass: boolean) => {
    let inClass = false;
    while (i < n) {
      const c = script[i]!;
      if (c === "\\") { i += 2; continue; }
      if (allowClass && c === "[" && !inClass) { inClass = true; i++; continue; }
      if (allowClass && c === "]" && inClass) { inClass = false; i++; continue; }
      if (c === delim && !inClass) { i++; return; }
      if (c === "\n") return;
      i++;
    }
  };

  while (i < n) {
    while (i < n && (script[i] === " " || script[i] === "\t" || script[i] === "\n" || script[i] === "\r" || script[i] === ";" || script[i] === "{" || script[i] === "}")) {
      i++;
    }
    if (i >= n) break;
    if (script[i] === "#") {
      while (i < n && script[i] !== "\n") i++;
      continue;
    }
    if (skipAddress()) {
      skipSpaces();
      if (script[i] === ",") {
        i++;
        skipAddress();
      }
    }
    skipSpaces();
    while (i < n && (script[i] === "!" || script[i] === " " || script[i] === "\t")) i++;
    if (i >= n) break;
    const cmd = script[i]!;
    if (cmd === ";" || cmd === "\n" || cmd === "\r" || cmd === "{" || cmd === "}") continue;
    if (cmd === "#") {
      while (i < n && script[i] !== "\n") i++;
      continue;
    }
    i++;

    if (cmd === "w" || cmd === "W") {
      const target = readFilename();
      if (target) writes.push(target);
    } else if (cmd === "r" || cmd === "R") {
      const target = readFilename();
      if (target) reads.push(target);
    } else if (cmd === "s") {
      if (i < n && script[i] !== "\n") {
        const delim = script[i++]!;
        skipDelimitedPattern(delim, true);
        skipDelimitedPattern(delim, false);
        while (i < n && script[i] !== "\n" && script[i] !== "\r" && script[i] !== ";" && script[i] !== "}") {
          const f = script[i]!;
          if (f === "w" || f === "W") {
            i++;
            const target = readFilename();
            if (target) writes.push(target);
            break;
          }
          i++;
        }
      }
    } else if (cmd === "y") {
      if (i < n && script[i] !== "\n") {
        const delim = script[i++]!;
        skipDelimitedPattern(delim, false);
        skipDelimitedPattern(delim, false);
      }
    } else if (cmd === "a" || cmd === "i" || cmd === "c" || cmd === ":" || cmd === "b" || cmd === "t" || cmd === "T") {
      while (i < n) {
        if (script[i] === "\\" && i + 1 < n && script[i + 1] === "\n") { i += 2; continue; }
        if (script[i] === "\n") break;
        i++;
      }
    }
  }
  return { reads, writes };
}

const isEtcPath = (p: string) => p === "/etc" || p.startsWith("/etc/");

/** True when a `sed`/`gsed` command in-place edits or `w`/`W`/`s///w`-writes into `/etc`. */
function sedWritesEtc(text: string): boolean {
  const words = shellWords(text, true);
  const { vi, verb } = effectiveVerb(words);
  if (verb !== "sed" && verb !== "gsed") return false;
  const operands = operandIndices(words, vi).map((i) => words[i] as string);
  const { inPlace, scripts, files } = analyzeSedArgs(operands, -1);
  if (inPlace && files.some((f) => isEtcPath(posix.normalize(f)))) return true;
  return scripts.some((s) => parseSedScript(s).writes.some((t) => isEtcPath(posix.normalize(t))));
}

/** Every command nested inside `text`, recursively (to a fixed depth), as raw part texts. */
function nestedParts(text: string, depth = 0): string[] {
  if (depth >= 4) return [];
  const out: string[] = [];
  for (const body of nestedBodies(text)) {
    for (const p of scanAst(body).parts) {
      out.push(p.text);
      out.push(...nestedParts(p.text, depth + 1));
    }
  }
  return out;
}

// --- Control flow and xargs: commands a part runs without being its first word -----------------------------

const FLOW_KEYWORD = /^(?:(?:then|do|else|elif|if|while|until|!)\s+|\{\s+)/;
const CASE_HEADER = /^case\s+\S+\s+in\s+/;
const CASE_ARM = /^\(?[^\s()|]+(?:\|[^\s()|]+)*\)\s*/;
/** xargs options that take the next word as their value. */
const XARGS_VALUE_OPTIONS = new Set(["-I", "-n", "-P", "-L", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--max-lines", "--max-chars", "--eof"]);

/** The command `xargs [options] cmd args…` runs, or undefined when the part is not an xargs with one. */
function xargsCommand(text: string): string | undefined {
  const words = shellWords(normalizeCommand(text));
  const at = words.findIndex((w) => w.slice(w.lastIndexOf("/") + 1) === "xargs");
  if (at !== 0) return undefined;
  let i = 1;
  while (i < words.length && (words[i] as string).startsWith("-")) {
    const w = words[i] as string;
    if (w === "--") { i++; break; }
    i += XARGS_VALUE_OPTIONS.has(w) ? 2 : 1;
  }
  return i < words.length ? words.slice(i).join(" ") : undefined;
}

/**
 * The commands a part runs that its first word does not show: the command after `then`, `do`, `else`, `if`,
 * `while`, `until`, `!` or `{`, the command in a `case` arm, and the command `xargs` runs. Recursive.
 */
function flowCommands(text: string, depth = 0): string[] {
  if (depth >= 6) return [];
  const out: string[] = [];
  const add = (t: string) => {
    const next = t.trim();
    if (next && next !== text) { out.push(next); out.push(...flowCommands(next, depth + 1)); }
  };
  let t = text.trim();
  for (let again = true; again; ) {
    again = false;
    for (const re of [FLOW_KEYWORD, CASE_HEADER, CASE_ARM]) {
      const stripped = t.replace(re, "");
      if (stripped !== t && stripped.trim() !== "") { t = stripped.trim(); again = true; }
    }
  }
  if (t !== text.trim()) add(t);
  const x = xargsCommand(t);
  if (x !== undefined) add(x);
  return out;
}

// --- Part patterns ----------------------------------------------------------------------------------------

const DISK = "(?:sd|hd|vd|xvd|nvme|mmcblk|disk|md|dm-|mapper/)";
/** A block device the owner cares about: whole disks, partitions, LVM/device-mapper volumes, by-id links. */
const BLOCK_DEV =
  "/dev/(?:(?:sd|hd|vd|xvd)[a-z]+\\d*|nvme\\d+n\\d+(?:p\\d+)?|mmcblk\\d+(?:p\\d+)?|disk\\d+(?:s\\d+)?|disk/by-\\S+|mapper/\\S+|dm-\\d+|md\\d+|loop\\d+)(?!\\w)";
const ETC = "['\"]?/etc(?:/|(?=[\\s'\";|&]|$))";
const NOT_SEP = "[^|;&\\n]";
const INTERPRETERS = "(?:sh|bash|zsh|dash|ksh|ash|fish|mksh|python3?|perl|ruby|node|bun|php|lua)";

const DELETE_REASONS = ["recursive deletion", "find -delete", "find -exec rm", "xargs rm"] as const;

const PART_PATTERNS: [string, RegExp][] = [
  ["recursive deletion", /\brm\s+(?:\S+\s+)*?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$|['")])/],
  ["find -delete", new RegExp(`\\bfind\\b${NOT_SEP}*\\s-delete\\b`)],
  ["find -exec rm", new RegExp(`\\bfind\\b${NOT_SEP}*-exec\\s+rm\\b`)],
  ["xargs rm", new RegExp(`\\bxargs\\b${NOT_SEP}*?\\srm\\b`)],
  ["chmod 777", new RegExp(`\\bchmod\\b${NOT_SEP}*\\s(?:0?777|(?:a|ugo)[+=]rwx)\\b`)],
  ["mkfs", /\bmkfs\b/],
  ["dd", new RegExp(`\\bdd\\s+(?:\\S+\\s+)*?(?:if|of)=`)],
  [
    "write to a block device",
    new RegExp(`(?:>>?\\|?|\\btee\\b(?:\\s+-\\S+)*|\\bof=)\\s*['"]?/dev/${DISK}`),
  ],
  [
    "write into /etc",
    new RegExp(
      [
        `>>?\\|?\\s*${ETC}`,
        `\\btee\\b${NOT_SEP}*?\\s${ETC}`,
        `\\b(?:cp|mv|install|ln|rsync|rm|chmod|chown|truncate)\\b${NOT_SEP}*?\\s${ETC}`,
      ].join("|"),
    ),
  ],
  [
    "inline interpreter script",
    /\bdeno\s+eval\b/,
  ],
  [
    "stopping or killing processes or services",
    new RegExp(
      [
        `\\b(?:kill|pkill|killall)\\b`,
        `\\bsystemctl\\b${NOT_SEP}*\\b(?:stop|kill|restart|disable|mask|isolate|poweroff|reboot|halt)\\b`,
        `\\bservice\\s+\\S+\\s+(?:stop|restart)\\b`,
        `\\b(?:shutdown|reboot|poweroff|halt)\\b`,
        `\\binit\\s+[06]\\b`,
        `\\b(?:docker|podman)\\s+(?:container\\s+)?(?:stop|kill|restart)\\b`,
      ].join("|"),
    ),
  ],
  ["SQL DROP", /\bdrop\s+(?:table|database|schema|index|view|user|role)\b/i],
  ["SQL TRUNCATE", /\btruncate\s+(?!-)\S/i],
  [
    "container removal or prune",
    /\b(?:docker|podman|nerdctl)\s+(?:(?:container|image|volume|network|system|builder|buildx)\s+)?(?:rm|rmi|prune)\b/,
  ],
  [
    "git force push",
    new RegExp(`\\bgit\\b${NOT_SEP}*?\\bpush\\b${NOT_SEP}*?\\s(?:-f|--force(?:-with-lease)?)(?=[\\s=]|$)`),
  ],
  ["git reset --hard", new RegExp(`\\bgit\\b${NOT_SEP}*?\\breset\\b${NOT_SEP}*?\\s--hard\\b`)],
  [
    "git clean",
    new RegExp(`\\bgit\\b${NOT_SEP}*?\\bclean\\b${NOT_SEP}*?\\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\\s|$)`),
  ],
  ["disk wipe", /\b(?:shred|wipefs|blkdiscard)\b/],
];

const DELETE_FROM = /\bdelete\s+from\s+[^;]*/gi;

function hasDeleteWithoutWhere(text: string): boolean {
  return [...text.matchAll(DELETE_FROM)].some((m) => !/\bwhere\b/i.test(m[0]));
}

const DOWNLOADER = /^(?:sudo\s+(?:-\S+\s+)*)?(?:curl|wget)\b/;
const PROCESS_SUBSTITUTED_DOWNLOAD = new RegExp(
  `^(?:sudo\\s+(?:-\\S+\\s+)*)?${INTERPRETERS}(?:\\s+-\\S*)*\\s+(?:<\\s*)?<\\(\\s*(?:curl|wget)\\b`,
);
/**
 * An interpreter that runs its standard input: no script operand, or `-s` (whose operands are the script's
 * arguments). Redirections are dropped first, so `sh 2>&1` and `bash >log` still read the pipe.
 */
const READS_STDIN = new RegExp(
  `^(?:sudo\\s+(?:-\\S+\\s+)*)?${INTERPRETERS}(?:(?:\\s+-\\S*)*|(?:\\s+-\\S*)*\\s+-[a-zA-Z]*s[a-zA-Z]*(?:\\s.*)?)$`,
);
/** A redirection with its target: `2>&1`, `>/dev/null`, `>> log`, `&>out`, `<in`. */
const REDIRECTION = /\s+(?:\d+|&)?(?:>>?|<|>&|<&)\|?\s*(?:&?\d+-?|-|"[^"]*"|'[^']*'|[^\s;&|<>]+)/g;

function isInlineInterpreterWords(words: string[]): boolean {
  const vi = verbIndex(words);
  const verb = posix.basename(words[vi] ?? "");
  if (verb === "eval") return words.length > vi + 1;
  const run = interpreterRun(words, vi, verb);
  if (run === undefined) return false;
  if (run.inline) return true;
  return words.some((w) => isHereOp(w)) && run.script === -1;
}

function isInlineInterpreter(canon: string, text: string): boolean {
  return isInlineInterpreterWords(wordsOf(canon)) || isInlineInterpreterWords(shellWords(normalizeCommand(text)));
}

function collectNestedBodyReasons(body: string, env: Expand, depth: number, out: Set<string>): void {
  if (depth >= 4) return;
  const subRaw = scanAst(body).parts;
  const subTexts = subRaw.map((p) => stripWrappers(p.text));
  const subCanons = subRaw.map((p) => canonical(p.text, env));
  for (let j = 0; j < subRaw.length; j++) {
    for (const r of partReasons(subRaw, subTexts, subCanons, j, env, depth + 1)) out.add(r);
  }
}

function partReasons(parts: RawPart[], texts: string[], canons: string[], i: number, env?: Expand, depth = 0): string[] {
  const text = texts[i] as string;
  const canon = canons[i] as string;
  const reasons = new Set(PART_PATTERNS.filter(([, re]) => re.test(text) || re.test(canon)).map(([reason]) => reason));
  if (sedWritesEtc(text)) reasons.add("write into /etc");
  if (awkPartExecutes(text) || isInlineInterpreter(canon, text)) reasons.add("inline interpreter script");
  if (hasDeleteWithoutWhere(text)) reasons.add("SQL DELETE without WHERE");
  if (PROCESS_SUBSTITUTED_DOWNLOAD.test(text)) reasons.add("download piped to a shell");
  else if (READS_STDIN.test(normalizeCommand(text.replace(REDIRECTION, "")))) {
    for (let j = i; j > 0 && /^\|&?$/.test((parts[j] as RawPart).sep); j--) {
      if (DOWNLOADER.test(normalizeCommand(texts[j - 1] as string))) {
        reasons.add("download piped to a shell");
        break;
      }
    }
  }
  if (env && depth < 4) {
    for (const body of nestedBodies(parts[i]!.text)) {
      collectNestedBodyReasons(body, env, depth, reasons);
    }
  }
  return [...reasons];
}

// --- Paths ------------------------------------------------------------------------------------------------

const GLOB = /[*?[]|\{[^}]*,[^}]*\}/;
const BARE_GLOB = /^(?:\.?\*+|\.\[!\.\]\*|\.\.\?\*)$/;

/** A shell glob as a regex; `*` also matches a leading dot, so the check fails closed. Invalid bracket ranges fall back to literal matching. */
function globRe(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i] as string;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++;
        re += ".*";
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i + 2);
      if (end === -1) re += "\\[";
      else {
        const body = glob.slice(i + 1, end).replace(/^!/, "^");
        const escaped = body.replace(/\\/g, "\\\\");
        let valid = false;
        try {
          new RegExp(`^[${escaped}]$`);
          valid = true;
        } catch {
          valid = false;
        }
        if (valid) {
          re += `[${escaped}]`;
          i = end;
        } else {
          re += "\\[";
        }
      }
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) re += "\\{";
      else {
        re += `(?:${glob.slice(i + 1, end).split(",").map((a) => a.replace(/[.+^${}()|[\]\\*?]/g, "\\$&")).join("|")})`;
        i = end;
      }
    } else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  try {
    return new RegExp(`^${re}$`);
  } catch {
    return new RegExp(`^${glob.replace(/[.+^${}()|[\]\\*?]/g, "\\$&")}$`);
  }
}

/** `word` as an absolute path: absolute words as they are, relative ones against `cwd`; null when unknown. */
function resolveWord(word: string, cwd: string | null): string | null {
  if (word === "" || word.startsWith("-") || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(word)) return null;
  if (word.startsWith("/")) return posix.resolve(word);
  return cwd === null ? null : posix.resolve(cwd, word);
}

/** Whether `p` is `/`, the home directory or an ancestor of it. A trailing bare glob stands for the directory. */
function isRootOrHome(word: string, cwd: string | null, home: string): boolean {
  const resolved = resolveWord(word, cwd);
  if (resolved === null) return false;
  let p = resolved;
  if (p !== "/" && BARE_GLOB.test(posix.basename(p))) p = posix.dirname(p);
  const ancestors = ["/"];
  if (home !== "" && home !== "/") {
    const segs = home.split("/").filter(Boolean);
    for (let k = 1; k <= segs.length; k++) ancestors.push(`/${segs.slice(0, k).join("/")}`);
  }
  if (GLOB.test(p)) {
    const re = globRe(p);
    return ancestors.some((a) => re.test(a));
  }
  return ancestors.includes(p);
}

/** An operand without a leading `(`, or a trailing `)`, backtick or `;` left by a substitution or subshell. */
const normalizeOperand = (token: string): string => token.replace(/^\(+/, "").replace(/[)`;]+$/, "");

const recursiveFlag = (t: string) => /^-[a-zA-Z]*[rR]/.test(t) || t === "--recursive";

/** Hard limits that never run: deletion of `/`, home or an ancestor, in the cwd the command has reached. */
function deletionReasons(canon: string, cwd: string | null, home: string, pipedFromRoot: boolean): string[] {
  const reasons: string[] = [];
  for (const m of canon.matchAll(/\brm\b([^|;&\n]*)/g)) {
    const tokens = (m[1] as string).split(/\s+/).filter(Boolean);
    if (tokens.includes("--no-preserve-root")) reasons.push("rm -rf on / or ~");
    if (!tokens.some(recursiveFlag)) continue;
    for (const token of tokens) {
      if (token.startsWith("-") && token !== "-") continue;
      if (isRootOrHome(normalizeOperand(token), cwd, home)) reasons.push("rm -rf on / or ~");
    }
  }
  for (const m of canon.matchAll(/\bfind\b([^|;&\n]*)/g)) {
    const tokens = (m[1] as string).split(/\s+/).filter(Boolean);
    const roots: string[] = [];
    for (const t of tokens) {
      if (/^-(?:H|L|P|O\d|D\S*)$/.test(t)) continue;
      if (t.startsWith("-") || t.startsWith("(") || t.startsWith("!")) break;
      roots.push(normalizeOperand(t));
    }
    if (roots.length === 0) roots.push(".");
    const deletes =
      tokens.includes("-delete") ||
      tokens.some((t, k) => /^-(?:exec|execdir|ok|okdir)$/.test(t) && posix.basename(tokens[k + 1] ?? "") === "rm");
    if (deletes && roots.some((r) => isRootOrHome(r, cwd, home))) reasons.push("find -delete or -exec rm on / or ~");
  }
  if (pipedFromRoot) {
    for (const m of canon.matchAll(/\bxargs\b[^|;&\n]*?\brm\b([^|;&\n]*)/g)) {
      if ((m[1] as string).split(/\s+/).some(recursiveFlag)) reasons.push("xargs rm -r on / or ~");
    }
  }
  return reasons;
}

/** Whether a resolved path is a scratch directory or under one. */
function underScratch(path: string, scratch: readonly string[]): boolean {
  return scratch.some((d) => path === d || path.startsWith(`${d}/`));
}

/** Whether a resolved path is strictly under a scratch directory: the directory itself is not disposable. */
function belowScratch(path: string, scratch: readonly string[]): boolean {
  // Equality with any scratch entry wins over being a descendant of another one: with `$TMPDIR=/tmp/x`
  // and both in the list, `$TMPDIR` is still the scratch directory itself, not a disposable path under /tmp.
  if (scratch.some((d) => path === d)) return false;
  return scratch.some((d) => path.startsWith(`${d}/`));
}

/**
 * Whether a deletion operand resolves, from `cwd`, to a scratch path. A variable, a substitution, a glob leaving
 * the directory through `..`, or a word that cannot be resolved is not scratch: the reason stays.
 */
function scratchOperand(word: string, cwd: string | null, prot: Protected): boolean {
  let w = normalizeOperand(word);
  if (prot.tmpDir !== undefined) w = w.replace(/\$\{TMPDIR\}|\$TMPDIR(?![A-Za-z0-9_])/g, prot.tmpDir);
  if (w === "" || w.startsWith("-") || /[$`(]/.test(w)) return false;
  if (GLOB.test(w)) {
    if (/(?:^|\/)\.\.(?:\/|$)/.test(w)) return false;
    const cut = w.search(/[*?[{]/);
    const prefix = w.slice(0, cut);
    const dir = prefix.endsWith("/") ? prefix : posix.dirname(prefix);
    const p = resolveWord(dir === "" ? "." : dir, cwd);
    return p !== null && belowScratch(prot.resolve(p), prot.scratch);
  }
  const p = resolveWord(w, cwd);
  return p !== null && belowScratch(prot.resolve(p), prot.scratch);
}

/** Whether every operand a reason is about resolves inside scratch from `cwd`; false keeps the reason. */
function deletionInsideScratch(canon: string, reason: string, cwd: string | null, prot: Protected): boolean {
  if (reason === "recursive deletion") {
    let seen = false;
    for (const m of canon.matchAll(/\brm\b([^|;&\n]*)/g)) {
      const tokens = (m[1] as string).split(/\s+/).filter(Boolean);
      if (!tokens.some(recursiveFlag)) continue;
      const operands = tokens.filter((t) => t === "-" || !t.startsWith("-"));
      if (operands.length === 0 || !operands.every((t) => scratchOperand(t, cwd, prot))) return false;
      seen = true;
    }
    return seen;
  }
  if (reason === "find -delete" || reason === "find -exec rm") {
    let seen = false;
    for (const m of canon.matchAll(/\bfind\b([^|;&\n]*)/g)) {
      const tokens = (m[1] as string).split(/\s+/).filter(Boolean);
      const deletes = tokens.includes("-delete")
        || tokens.some((t, k) => /^-(?:exec|execdir|ok|okdir)$/.test(t) && posix.basename(tokens[k + 1] ?? "") === "rm");
      if (!deletes) continue;
      const roots: string[] = [];
      for (const t of tokens) {
        if (/^-(?:H|L|P|O\d|D\S*)$/.test(t)) continue;
        if (t.startsWith("-") || t.startsWith("(") || t.startsWith("!")) break;
        roots.push(normalizeOperand(t));
      }
      if (roots.length === 0) roots.push(".");
      if (!roots.every((r) => scratchOperand(r, cwd, prot))) return false;
      seen = true;
    }
    return seen;
  }
  return false;
}

const FORK_BOMB = /([^\s(){}|&;]+)\s*\(\)\s*\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;?\s*\1/;
const FORK_BOMB_KEYWORD = /\bfunction\s+([^\s(){}|&;]+)\s*(?:\(\)\s*)?\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;?\s*\1/;

function neverReasons(text: string): string[] {
  const reasons: string[] = [];
  if (FORK_BOMB.test(text) || FORK_BOMB_KEYWORD.test(text)) reasons.push("fork bomb");
  if (
    new RegExp(`\\bmkfs\\S*${NOT_SEP}*\\s['"]?/dev/`).test(text) ||
    new RegExp(`\\bdd\\b${NOT_SEP}*\\sof=['"]?${BLOCK_DEV}`).test(text) ||
    new RegExp(`>>?\\|?\\s*['"]?${BLOCK_DEV}`).test(text) ||
    new RegExp(`\\b(?:shred|wipefs|blkdiscard)\\b${NOT_SEP}*\\s['"]?${BLOCK_DEV}`).test(text)
  ) {
    reasons.push("mkfs or dd on a disk");
  }
  return reasons;
}

// --- Rho's own files --------------------------------------------------------------------------------------

const WRITE_VERBS = new Set([
  "tee", "cp", "mv", "rm", "truncate", "ln", "install", "chmod", "chown", "chgrp", "touch", "rsync", "rmdir",
  "unlink", "shred", "curl", "wget", "scp", "mkdir",
]);
/** Commands that, given the config directory itself, only name or enter it. */
const NAMES_ONLY = new Set([
  "ls", "cd", "pushd", "popd", "pwd", "stat", "du", "test", "[", "[[", "echo", "printf", "realpath", "dirname",
  "basename", "readlink", "tree", "mkdir", "true", ":",
]);
const SEARCHERS = new Set(["rg", "ag", "ack", "tar", "zip", "7z", "7za", "rsync"]);
const RECURSIVE_WITH_FLAG = new Set(["grep", "egrep", "fgrep", "cp", "scp"]);

interface Protected {
  files: readonly string[];
  dirs: readonly string[];
  /** rho's own working trees (the workspace, the data dir): inside one, a path is not "rho's config" even under a config dir. */
  trees: readonly string[];
  ssh: string | null;
  agentDir: string | null;
  /** Subpaths under agentDir whose writes are ordinary writes: skills/ and mcp.json. */
  skillsDir: string | null;
  mcpJson: string | null;
  /** Files under the agent dir that keep their ordinary treatment (the memory files). */
  agentExempt: readonly string[];
  /** pi's credential stores. */
  credentials: readonly string[];
  home: string;
  /** Scratch directories whose deletion is not a risk reason. */
  scratch: readonly string[];
  /** `$TMPDIR`'s value for operands that name it. */
  tmpDir: string | undefined;
  /** Resolves a path through symlinks and `..` before comparing it with `scratch` and the trees. */
  resolve: (path: string) => string;
}

/** Strictly read-only commands: a path they are given is read, never written (a redirect still writes). */
const READ_ONLY_VERBS = new Set([
  "cat", "less", "more", "head", "tail", "ls", "stat", "file", "wc", "du", "diff", "cmp", "grep", "egrep", "fgrep", "rg", "ag", "ack", "jq",
  "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "find",
  "cd", "pushd", "popd", "pwd", "echo", "printf", "test", "[", "[[", "true", ":", "realpath", "dirname", "basename", "readlink",
]);
const SCRIPT_RUNNERS = /^(?:python[\d.]*|node|nodejs|bun|deno|bash|sh|zsh|dash|ksh|ash|fish|mksh|ruby|perl|php|lua|tsx|ts-node|uv)$/;
/** Commands whose destination, when none is named, is the directory they run in. */
const IMPLICIT_CWD = new Set(["git", "npm", "pnpm", "yarn", "pip", "pip3", "uv", "tar", "unzip", "wget", "curl", "ln", "cpio"]);

/** Commands that re-parse arguments as shell code or command lines (unmark globs and split inner quotes). */
const COMMAND_RUNNERS = new Set(["eval", "exec", "source", ".", "xargs"]);

/** Commands that expand a quoted glob themselves (git's pathspecs, archivers, download globs). */
const UNQUOTES_GLOBS = new Set(["git", "eval", "exec", "source", ".", "xargs", "rsync", "scp", "tar", "zip", "unzip", "7z", "curl", "wget"]);

const isOption = (w: string) => w.startsWith("-") && w !== "-";

/** Whether a verb, given its words, only reads. A find that executes, deletes or writes does not. */
function strictlyReadOnly(verb: string, words: string[], awkExecutes = false): boolean {
  // awk reads its operands; what it writes is named in its program (`print > "f"`, scanned apart), in-place edit, or system()/pipe.
  if (verb === "awk" || verb === "gawk" || verb === "mawk") return !awkExecutes && !words.some((t) => /inplace/.test(t));
  if (!READ_ONLY_VERBS.has(verb)) return false;
  return !(verb === "find" && words.some((t) => /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$/.test(t)));
}

const BUN_INSTALLERS = new Set(["add", "i", "install", "build", "x", "create", "link", "pm", "remove", "rm", "update", "upgrade", "init", "patch", "publish", "unlink"]);
const DENO_INSTALLERS = new Set(["compile", "install", "add", "remove", "uninstall", "upgrade", "init", "bundle", "publish"]);
const UV_INSTALLERS = new Set(["pip", "add", "sync", "remove", "tool", "venv", "init", "lock", "build", "publish", "python", "cache"]);

/**
 * What one letter of an interpreter's short-option cluster does: nothing more (`flag`), run inline code, read
 * the program from stdin, edit files in place, take a value (the rest of the cluster, else the next word), take
 * only the rest of the cluster, take the digits after it, or name the module or the script file to run.
 */
type Letter = "flag" | "inline" | "stdin" | "inplace" | "value" | "rest" | "digits" | "module" | "script";

interface Interpreter {
  short: Readonly<Record<string, Letter>>;
  /** What a letter not listed does: a value, so an unknown option can only make the check ask more. */
  other: Letter;
  /** Long options that run inline code, or name the script; known long flags. Any other long option without `=` takes the next word. */
  longInline: readonly string[];
  longScript: readonly string[];
  longFlag: RegExp;
  /** Words starting with `+` are options too (the shells' `+o`, `+x`). */
  plus?: boolean;
  /** The interpreter takes a subcommand first. */
  sub?: "bun" | "deno" | "uv";
}

const letters = (s: string, what: Letter): Record<string, Letter> => Object.fromEntries([...s].map((c) => [c, what]));
const SHELL: Interpreter = {
  short: { c: "inline", s: "stdin", o: "value", O: "value" }, other: "flag", plus: true, longInline: ["--command"], longScript: [],
  longFlag: /^--(?:login|norc|noprofile|posix|restricted|verbose|version|help|debugger|dump-(?:po-)?strings|noediting|pretty-print)$/,
};
const PYTHON: Interpreter = {
  short: { ...letters("bBdEhiIOPqRsSuvVx?", "flag"), c: "inline", m: "module", W: "value", X: "value" }, other: "value",
  longInline: [], longScript: [], longFlag: /^--(?:help(?:-\w+)?|version)$/,
};
const NODE: Interpreter = {
  short: { ...letters("cihv", "flag"), e: "inline", p: "inline", r: "value", C: "value" }, other: "value",
  longInline: ["--eval", "--print"], longScript: [],
  longFlag: /^--(?:watch|test|check|interactive|inspect(?:-brk|-wait)?|enable-source-maps|preserve-symlinks(?:-main)?|expose-gc|no-[\w-]+|trace-[\w-]+|throw-deprecation|pending-deprecation|abort-on-uncaught-exception|frozen-intrinsics|experimental-[\w-]+|harmony[\w-]*|version|help)$/,
};
const BUN: Interpreter = {
  short: { ...letters("ibhv", "flag"), e: "inline", p: "inline", ...letters("rFdlc", "value") }, other: "value",
  longInline: ["--eval", "--print"], longScript: [], sub: "bun",
  longFlag: /^--(?:watch|hot|smol|bun|silent|if-present|prefer-offline|prefer-latest|expose-gc|throw-deprecation|pending-deprecation|preserve-symlinks(?:-main)?|check|interactive|zero-fill-buffers|cpu-prof(?:-md)?|heap-prof(?:-md)?|revision|version|help|workspaces|parallel|sequential|no-[\w-]+|trace-[\w-]+|experimental-[\w-]+|use-[\w-]+|tls-m(?:in|ax)-v[\d.]+|insecure-http-parser|redis-preconnect|sql-preconnect|jsx-side-effects|ignore-dce-annotations)$/,
};
const DENO: Interpreter = {
  short: { ...letters("AqhVr", "flag"), e: "inline", p: "inline", c: "value", L: "value" }, other: "value",
  longInline: ["--eval", "--print"], longScript: [], sub: "deno",
  longFlag: /^--(?:allow-[\w-]+|deny-[\w-]+|unstable[\w-]*|no-[\w-]+|watch|check|reload|quiet|cached-only|frozen|inspect(?:-brk|-wait)?|env-file|env|node-modules-dir|help|version)$/,
};
const RUBY: Interpreter = {
  short: { ...letters("acdhlnpsSUvwy", "flag"), e: "inline", i: "inplace", ...letters("IrCEF", "value"), ...letters("xWKT", "rest"), 0: "digits" },
  other: "value", longInline: [], longScript: [],
  longFlag: /^--(?:version|help|verbose|yjit|jit|copyright|(?:enable|disable)-[\w-]+)$/,
};
const PERL: Interpreter = {
  short: { ...letters("achnpsStTuUvwWX", "flag"), e: "inline", E: "inline", i: "inplace", ...letters("IMm", "value"), ...letters("xCdDVF", "rest"), l: "digits", 0: "digits" },
  other: "value", longInline: [], longScript: [], longFlag: /^--(?:help|version)$/,
};
const PHP: Interpreter = {
  short: { ...letters("hilmnqsvwHe", "flag"), a: "stdin", ...letters("rBRE", "inline"), ...letters("fF", "script"), ...letters("cdztS", "value") },
  other: "value", longInline: ["--run", "--process-begin", "--process-code", "--process-end"], longScript: ["--file", "--process-file"],
  longFlag: /^--(?:help|info|syntax-check|modules|version|no-php-ini|hide-args|strip|no-chdir|syntax-highlight|syntax-highlighting)$/,
};
const LUA: Interpreter = { short: { ...letters("ivEW", "flag"), e: "inline", l: "value" }, other: "value", longInline: [], longScript: [], longFlag: /^$/ };
const UV: Interpreter = {
  short: { ...letters("qvUns", "flag"), m: "module", p: "value", w: "value" }, other: "value", longInline: [], longScript: [], sub: "uv",
  longFlag: /^--(?:no-[\w-]+|all-[\w-]+|frozen|locked|isolated|active|script|gui-script|dev|only-dev|exact|inexact|offline|quiet|verbose|reinstall|refresh|upgrade|native-tls|preview|compile-bytecode|managed-python|module|help|version)$/,
};

const INTERPRETERS_BY_NAME = new Map<string, Interpreter>([
  ["node", NODE], ["nodejs", NODE], ["tsx", NODE], ["ts-node", NODE], ["bun", BUN], ["deno", DENO], ["ruby", RUBY], ["perl", PERL],
  ["php", PHP], ["lua", LUA], ["uv", UV],
]);

function interpreterOf(verb: string): Interpreter | undefined {
  if (/^python[\d.]*$/.test(verb)) return PYTHON;
  if (SHELLS.has(verb)) return SHELL;
  return INTERPRETERS_BY_NAME.get(verb);
}

/** A script operand that is the program on stdin. */
const STDIN_SCRIPT = /^(?:-|\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+)$/;
const INSTALLER_MODULES = /^(?:pip\d*|venv|zipfile|tarfile|ensurepip)$/;

/** How an interpreter is run: the index of its script operand (-1 for none), and whether its code is inline, on stdin, or an in-place edit. */
interface Run { script: number; inline: boolean; stdin: boolean; inPlace: boolean }

/** The operand indices after `vi`, redirections and their targets left out. */
function operandIndices(words: string[], vi: number): number[] {
  const out: number[] = [];
  for (let i = vi + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (isWriteOp(w)) i += words[i + 1] === "&" ? 2 : 1;
    else if (isReadOp(w) || isHereOp(w)) i++;
    else out.push(i);
  }
  return out;
}

/** How the interpreter `verb` at `vi` runs; undefined when `verb` is not one. Options after the script are the script's own. */
function interpreterRun(words: string[], vi: number, verb: string): Run | undefined {
  const spec = interpreterOf(verb);
  if (spec === undefined) return undefined;
  // A redirection or heredoc into the command could be its program.
  const run: Run = { script: -1, inline: false, stdin: words.some((w) => isReadOp(w) || isHereOp(w)), inPlace: false };
  const none = (o: Partial<Run> = {}): Run => ({ ...run, script: -1, ...o });
  const args = operandIndices(words, vi);
  let sub: string | undefined;
  let dashdash = false;
  for (let k = 0; k < args.length; k++) {
    const i = args[k] as number;
    const w = words[i] as string;
    if (!dashdash && w === "--") { dashdash = true; continue; }
    if (!dashdash && ((w.startsWith("-") && w !== "-") || (spec.plus === true && w.startsWith("+") && w.length > 1))) {
      if (w.startsWith("--")) {
        const name = w.split("=")[0] as string;
        if (spec.longInline.includes(name)) return none({ inline: true });
        if (spec.longScript.includes(name)) return { ...run, script: w.includes("=") ? i : (args[k + 1] ?? -1) };
        if (!w.includes("=") && !spec.longFlag.test(name)) k++;
        continue;
      }
      const body = w.slice(1);
      let takesNext = false;
      for (let c = 0; c < body.length; c++) {
        const what = spec.short[body[c] as string] ?? spec.other;
        if (what === "flag") continue;
        if (what === "inline") return none({ inline: true });
        if (what === "stdin") return none({ stdin: true });
        if (what === "inplace") return none({ inPlace: true });
        if (what === "digits") {
          while (c + 1 < body.length && /[0-9]/.test(body[c + 1] as string)) c++;
          continue;
        }
        const attached = c + 1 < body.length;
        if (what === "module" || what === "script") {
          const at = attached ? i : (args[k + 1] ?? -1);
          const name = attached ? body.slice(c + 1) : (words[at] ?? "");
          if (what === "module" && INSTALLER_MODULES.test(name)) return none();
          return { ...run, script: at };
        }
        takesNext = what === "value" && !attached;
        break;
      }
      if (takesNext) k++;
      continue;
    }
    if (STDIN_SCRIPT.test(w)) return none({ stdin: true });
    if (spec.sub !== undefined && sub === undefined) {
      sub = w;
      if (spec.sub === "bun") {
        if (BUN_INSTALLERS.has(w) || w === "exec") return none();
        if (w === "run") continue;
      } else if (spec.sub === "deno") {
        if (DENO_INSTALLERS.has(w)) return none();
        if (w === "eval" || w === "repl") return none({ inline: true });
        if (w === "run" || w === "serve") continue;
      } else {
        if (w !== "run") return none();
        continue;
      }
    }
    if (spec.sub === "deno" && /^(?:npm|jsr|https?):/.test(w)) return none();
    // `uv run python …`: the interpreter it runs is read in turn.
    if (spec.sub === "uv" && interpreterOf(posix.basename(w)) !== undefined) return interpreterRun(words, i, posix.basename(w));
    return { ...run, script: i };
  }
  // No script and no inline code: the program is read from stdin.
  return { ...run, stdin: true };
}

/**
 * Whether a part may take what is piped into it as code or as arguments: an interpreter that runs no script
 * file (its program is stdin, or inline code that can read stdin: `bash -c 'source /dev/stdin'`), `eval`,
 * `source` and `.`, or an `xargs` running a command that is not read-only.
 */
function consumesStdin(canon: string): boolean {
  const words = wordsOf(canon);
  const vi = verbIndex(words);
  const verb = posix.basename(words[vi] ?? "");
  if (verb === "eval" || verb === "source" || verb === ".") return true;
  if (verb === "xargs") {
    const run = xargsCommand(canon);
    if (run === undefined) return false; // xargs alone runs echo
    const inner = wordsOf(run);
    return !strictlyReadOnly(posix.basename(inner[verbIndex(inner)] ?? ""), inner);
  }
  const run = interpreterRun(words, vi, verb);
  return run !== undefined && (run.stdin || run.inline);
}

/**
 * The word index of the script an interpreter runs; -1 when the part runs no plain script file: inline code, a
 * program on stdin (`<`, `<<`, `<<<`, `-`, `/dev/stdin`, a shell's `-s`), an installer or builder form, an
 * in-place edit, or not an interpreter at all. A directly executed argv[0] is the verb and never scanned.
 */
function scriptWord(words: string[], vi: number, verb: string): number {
  const run = interpreterRun(words, vi, verb);
  if (run === undefined || run.inline || run.stdin || run.inPlace) return -1;
  return run.script;
}

/** Whether a command edits its file operands in place (the content writes a memory file stays exempt for). */
function inPlaceEdit(words: string[], vi: number, verb: string): boolean {
  const args = operandIndices(words, vi).map((i) => words[i] as string);
  if (verb === "sed" || verb === "gsed") return args.some((w) => /^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place"));
  if (verb === "awk" || verb === "gawk") {
    return args.some((w, k) => w === "-iinplace" || w === "--include=inplace" || ((w === "-i" || w === "--include") && args[k + 1] === "inplace"));
  }
  return interpreterRun(words, vi, verb)?.inPlace === true;
}

/** An `ln`'s operands (word indices) and its `-t`/`--target-directory`, option values left out. */
function lnOperands(words: string[], vi: number): { operands: number[]; tdir: string | null } {
  const operands: number[] = [];
  let tdir: string | null = null;
  let dashdash = false;
  const args = operandIndices(words, vi);
  for (let k = 0; k < args.length; k++) {
    const i = args[k] as number;
    const w = words[i] as string;
    if (dashdash || !isOption(w)) { operands.push(i); continue; }
    if (w === "--") { dashdash = true; continue; }
    if (w.startsWith("--")) {
      if (w.startsWith("--target-directory=")) tdir = w.slice("--target-directory=".length);
      else if (w === "--target-directory") tdir = words[args[++k] ?? -1] ?? null;
      else if (w === "--suffix") k++;
      continue;
    }
    const body = w.slice(1);
    for (let c = 0; c < body.length; c++) {
      if (body[c] === "t") { tdir = c + 1 < body.length ? body.slice(c + 1) : (words[args[++k] ?? -1] ?? null); break; }
      if (body[c] === "S") { if (c + 1 >= body.length) k++; break; }
    }
  }
  return { operands, tdir };
}

/**
 * The places an `ln`'s relative targets name, resolved as the kernel does: against the directory the link is
 * made in (the destination's directory, or the destination itself when it is a directory, or `-t`'s).
 */
function lnTargets(words: string[], vi: number, cwd: string | null): { idx: number; path: string }[] {
  const { operands, tdir } = lnOperands(words, vi);
  let dirs: string[];
  let targets: number[];
  if (tdir !== null) {
    dirs = [tdir];
    targets = operands;
  } else if (operands.length >= 2) {
    const dest = words[operands[operands.length - 1] as number] as string;
    dirs = [posix.dirname(dest), dest];
    targets = operands.slice(0, -1);
  } else return [];
  const out: { idx: number; path: string }[] = [];
  for (const t of targets) {
    const target = words[t] as string;
    if (target.startsWith("/") || target === "") continue;
    for (const d of dirs) {
      const base = resolveWord(d, cwd);
      if (base !== null) out.push({ idx: t, path: posix.resolve(base, target) });
    }
  }
  return out;
}

/** The top-level comma-separated alternatives of a brace body. */
function braceAlternatives(body: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === "," && depth === 0) {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  out.push(body.slice(start));
  return out;
}

const MAX_BRACES = 64;

/** A glob with its `{a,b}` alternatives expanded (they may hold `/`); null when there would be more than MAX_BRACES. */
function expandBraces(glob: string): string[] | null {
  let depth = 0;
  let open = -1;
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "{") {
      if (depth++ === 0) open = i;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      const alts = braceAlternatives(glob.slice(open + 1, i));
      if (alts.length < 2) continue;
      const out: string[] = [];
      for (const a of alts) {
        const sub = expandBraces(glob.slice(0, open) + a + glob.slice(i + 1));
        if (sub === null || out.length + sub.length > MAX_BRACES) return null;
        out.push(...sub);
      }
      return out;
    }
  }
  return [glob];
}

/** Whether a path (a glob too) can name `target` or something under it, and whether it can name an ancestor of it. */
function reach(path: string, target: string): { under: boolean; ancestor: boolean } {
  if (!GLOB.test(path)) {
    return { under: path === target || path.startsWith(`${target}/`), ancestor: path === "/" || target.startsWith(`${path}/`) };
  }
  // A glob is matched segment by segment, so one whose literal prefix sits above a root (`~/.agent?/…`,
  // `…/share/*/data/agent/…`, `…/{agent,x}/…`) counts; a `**` segment, or too many alternatives, could be anywhere.
  const alts = expandBraces(path);
  if (alts === null) return { under: true, ancestor: true };
  const ts = target.split("/");
  let under = false;
  let ancestor = false;
  for (const alt of alts) {
    const gs = posix.normalize(alt).split("/").filter((s, k) => s !== "" || k === 0);
    for (let k = 0; ; k++) {
      const g = gs[k];
      if (g === undefined) {
        if (k === ts.length) under = true;
        else ancestor = true;
        break;
      }
      // Only a whole `**` segment crosses directories; glued to text (`VARCHAR**`, Markdown bold) it is a plain `*`.
      if (g === "**") return { under: true, ancestor: true };
      if (k === ts.length) { under = true; break; }
      const t = ts[k] as string;
      if (!(GLOB.test(g) ? globRe(g).test(t) : g === t)) break;
    }
  }
  return { under, ancestor };
}

/**
 * The reasons a path (a glob too) reaches credentials or rho's agent directory; `writes` is whether the command
 * changes it. Memory files and `mcp.json` keep their exemption only for content writes (`exemptOk`): never a link,
 * move or copy. Writes under `<agentDir>/skills/` are ordinary writes.
 */
function installReasons(path: string, writes: boolean, _searches: boolean, prot: Protected, exemptOk = false): string[] {
  const glob = GLOB.test(path);
  const exemptMem = exemptOk && !glob && prot.agentExempt.includes(path);
  const exemptMcp = exemptOk && !glob && prot.mcpJson !== null && path === prot.mcpJson;
  const under = (root: string | null) => root !== null && reach(path, root).under;
  const reasons: string[] = [];
  if (prot.credentials.some((f) => { const r = reach(path, f); return r.under || (_searches && r.ancestor); })) {
    reasons.push("reads pi's credentials");
  }
  if (writes && !exemptMem && !exemptMcp && under(prot.agentDir) && !under(prot.skillsDir)) {
    reasons.push("writes rho's agent directory");
  }
  return reasons;
}

/** `word` with the owner-set variables that are set replaced by their values. */
function expandOwnerVars(word: string, vars: ShellEnv["ownerVars"]): string {
  return vars === undefined ? word : word.replace(OWNER_VARS, (m, a: string | undefined, b: string | undefined) => vars[(a ?? b)!] ?? m);
}

/** Every path a word could name: itself, each `/`- or `~/`-started substring (option values stuck to a flag), an attached short-option value. */
function wordPaths(word: string, cwd: string | null, home: string, agentDir?: string): string[] {
  const h = replaceHomeVars(word, home);
  const w = agentDir === undefined ? h : h.replace(AGENT_DIR_VARS, agentDir);
  const cands = new Set<string>([w]);
  if (home !== "" && /\$\{HOME[^}]*\}/.test(word)) {
    const hw = replaceHomeVars(word, home, true);
    if (hw !== h) cands.add(agentDir === undefined ? hw : hw.replace(AGENT_DIR_VARS, agentDir));
  }
  const eq = w.indexOf("=");
  if (eq > 0) cands.add(w.slice(eq + 1));
  if (/^-[A-Za-z]./.test(w) && !w.startsWith("--")) cands.add(w.slice(2));
  // A `~` left by quoting (a here-string's body, say) is expanded by the shell that later runs it.
  for (let i = 0; i < w.length; i++) {
    if (w[i] === "/" && i > 0) cands.add(w.slice(i));
    else if (w[i] === "~" && w[i + 1] === "/" && home !== "") cands.add(`${home}${w.slice(i + 1)}`);
  }
  const out: string[] = [];
  for (const c of cands) {
    const r = resolveWord(c.replace(/^&/, ""), cwd);
    if (r !== null) out.push(r);
  }
  return out;
}

/** A URL: never a local path, whatever its own path part says. */
const URL_WORD = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/**
 * The paths a word in an unknown cd's whole-command scan may mention: the word, its value after `=`, an attached
 * short-option value, and a path right after an expansion (`${P:-}/x`, `$(…)/x`) or a `:` list separator; each with
 * its trailing slashes stripped. Unlike wordPaths there are no candidates from every `/` inside the word, so `x/` or
 * `packages/*` never reads as `/`: `/` counts only when the word itself is `/` (or `/` followed by globs). A URL
 * never counts by its path.
 */
function mentionPaths(word: string, cwd: string | null, home: string, agentDir?: string, ownerVars?: ShellEnv["ownerVars"]): string[] {
  const h = replaceHomeVars(word, home);
  const w = expandOwnerVars(agentDir === undefined ? h : h.replace(AGENT_DIR_VARS, agentDir), ownerVars);
  if (URL_WORD.test(w)) return [];
  const cands = new Set<string>([w]);
  const eq = w.indexOf("=");
  if (eq > 0) cands.add(w.slice(eq + 1));
  if (/^-[A-Za-z]./.test(w) && !w.startsWith("--")) cands.add(w.slice(2));
  for (let i = 1; i < w.length; i++) if (w[i] === "/" && /[})`:]/.test(w[i - 1] as string)) cands.add(w.slice(i));
  const out: string[] = [];
  for (const raw of cands) {
    let c = raw.replace(/^&/, "");
    if (c.startsWith("~/") && home !== "") c = `${home}${c.slice(1)}`;
    if (c === "" || URL_WORD.test(c)) continue;
    const stripped = c.replace(/\/+$/, "");
    const bare = stripped === "" ? "/" : stripped;
    // `/` itself, or `/` and globs only: counted only when it is the whole word.
    if (/^\/(?:[*?]|\[[^\]]*\])*$/.test(bare)) {
      if (raw === w) out.push(bare);
      continue;
    }
    const r = resolveWord(bare, cwd);
    if (r !== null) out.push(r);
  }
  return out;
}

/** A short-option cluster (`-xvf`), or tar's dashless first word (`xzf`), holding `letter`. */
const clusterHas = (operands: string[], letter: string, dashless: boolean): boolean =>
  operands.some((w, k) => (/^-[a-zA-Z]+$/.test(w) || (dashless && k === 0 && /^[a-zA-Z]+$/.test(w))) && w.includes(letter));

/**
 * Whether a command with no named destination writes into the directory it runs in (git clone, tar -x, cpio -i,
 * a single-operand ln, unzip, wget, npm i).
 */
function writesIntoCwd(words: string[], vi: number, verb: string, verbWord: string): boolean {
  if (verbWord.includes("/") || SCRIPT_RUNNERS.test(verb) || !IMPLICIT_CWD.has(verb)) return false;
  const args = words.slice(vi + 1);
  const operands = operandIndices(words, vi).map((i) => words[i] as string);
  const hasAbs = (w: string) => !isOption(w) && w.startsWith("/");
  if (verb === "tar") {
    // Extracting: an `x` in any cluster, or --extract/--get (and their abbreviations).
    const extracts = clusterHas(operands, "x", true) || operands.some((w) => /^--(?:ext(?:r(?:a(?:ct?)?)?)?|get?)$/.test(w));
    return extracts && !args.some((w) => w === "-C" || w.startsWith("-C") || w.startsWith("--directory"));
  }
  if (verb === "cpio") {
    // Copy-in (extract) mode, unless -D/--directory names where.
    const extracts = clusterHas(operands, "i", false) || operands.some((w) => /^--ext(?:r(?:a(?:ct?)?)?)?$/.test(w));
    return extracts && !args.some((w) => w === "-D" || w.startsWith("-D") || w.startsWith("--directory"));
  }
  if (verb === "ln") {
    // `ln [-s] <target>`: the link is made in the directory it runs in, named after the target.
    const { operands: ops, tdir } = lnOperands(words, vi);
    return tdir === null && ops.length === 1;
  }
  if (verb === "unzip") return !args.some((w) => w === "-l" || w === "-d" || /^-d./.test(w));
  if (verb === "curl") return args.some((w) => w === "-O" || w === "--remote-name");
  return !args.some(hasAbs);
}

type Hit =
  | { kind: "file"; name: string }
  | { kind: "dir" }
  | { kind: "under"; rel: string }
  | { kind: "ssh" }
  | { kind: "ancestor" };

/**
 * Whether a glob segment could match `.` or `..`: one starting with `.` or `\`, one with a brace (which can expand to
 * anything), or one starting with a bracket expression that might match a leading dot. POSIX leaves open whether an
 * explicit `.` in a bracket does (older bash says yes), so a bracket counts when it holds `.`, `\` or a class, or is
 * negated. Any other bracket matches one ordinary character, so `['a','b']:` in a script's code is not an escape.
 */
function mayMatchDot(seg: string): boolean {
  if (/^[.\\]/.test(seg) || seg.includes("{")) return true;
  if (!seg.startsWith("[")) return false;
  // A `]` right after `[` (or `[!`, `[^`) is a literal member of the list, not its end.
  const negated = /^\[[!^]/.test(seg);
  const from = negated ? 2 : 1;
  const close = seg.indexOf("]", seg[from] === "]" ? from + 1 : from);
  if (close < 0) return false; // An unclosed `[` is a literal character.
  return negated || /[.\\[]/.test(seg.slice(from, close));
}

/**
 * Whether a path lies inside one of rho's working trees and cannot leave it: no `..` segment, and for a glob a literal
 * prefix inside the tree and no later segment that could match `.` or `..` (see `mayMatchDot`).
 */
function inTree(path: string, glob: boolean, prefix: string, trees: readonly string[]): boolean {
  if (path.split("/").includes("..")) return false;
  if (!glob) return trees.some((t) => path === t || path.startsWith(`${t}/`));
  const rest = path.slice(prefix.lastIndexOf("/") + 1).split("/");
  if (rest.some(mayMatchDot)) return false;
  return trees.some((t) => prefix.startsWith(`${t}/`));
}

function classify(path: string, prot: Protected, unsafeGlob = false): Hit[] {
  const glob = GLOB.test(path);
  const re = glob ? globRe(path) : null;
  const test = (target: string) => (re ? re.test(target) : path === target);
  const prefix = glob ? path.slice(0, path.search(/[*?[{]/)) : path;
  const hits: Hit[] = [];
  for (const f of prot.files) if (test(f)) hits.push({ kind: "file", name: posix.basename(f) });
  if (unsafeGlob || !inTree(path, glob, prefix, prot.trees)) {
    for (const d of prot.dirs) {
      if (test(d)) hits.push({ kind: "dir" });
      else if (prefix.startsWith(`${d}/`) && !hits.some((h) => h.kind === "file")) {
        hits.push({ kind: "under", rel: path.slice(d.length + 1) });
      } else if (!glob && path !== "/" && d.startsWith(`${path}/`)) hits.push({ kind: "ancestor" });
      else if (!glob && path === "/") hits.push({ kind: "ancestor" });
    }
  }
  if (prot.ssh !== null && (test(prot.ssh) || prefix.startsWith(`${prot.ssh}/`))) hits.push({ kind: "ssh" });
  return hits;
}

/** The words of a canonical part, redirection operators split off. */
function wordsOf(canon: string): string[] {
  return canon
    .replace(/\$\(|[<>]\(|[()`;|]/g, " ")
    .replace(/(\d*&?>>?\|?|\d*<{1,3})/g, " $1 ")
    .split(/\s+/)
    .filter(Boolean);
}

const isWriteOp = (t: string) => /^\d*&?>>?\|?$/.test(t);
const isReadOp = (t: string) => /^\d*<$/.test(t);
const isHereOp = (t: string) => /^\d*<<<?$/.test(t);
const isHereString = (t: string) => /^\d*<<<$/.test(t);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

/** Wrappers that run the command after them, with their options that take the next word as a value. */
const WRAPPER_VALUES: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(["-u", "-g", "-C", "-D", "-h", "-p", "-R", "-r", "-t", "-T", "-U", "--user", "--group", "--close-from", "--chdir", "--host", "--prompt", "--chroot", "--role", "--type", "--command-timeout", "--other-user"]),
  doas: new Set(["-u", "-C"]),
  env: new Set(["-u", "-C", "--unset", "--chdir"]),
  timeout: new Set(["-s", "-k", "--signal", "--kill-after"]),
  nice: new Set(["-n", "--adjustment"]),
  ionice: new Set(["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"]),
  stdbuf: new Set(["-i", "-o", "-e", "--input", "--output", "--error"]),
  time: new Set(["-f", "-o", "--format", "--output"]),
  exec: new Set(["-a"]),
  nohup: new Set(), command: new Set(), builtin: new Set(), "{": new Set(), "!": new Set(),
};

/**
 * The index in `words` of the command a part runs: past redirections (attached or spaced, with their targets),
 * assignments and wrappers with their options. `words.length` when there is none (a bare redirection or assignment).
 */
function verbIndex(words: string[]): number {
  let opts: ReadonlySet<string> | null = null;
  let duration = false; // timeout's duration is still to come
  for (let i = 0; i < words.length; ) {
    const w = words[i] as string;
    if (isWriteOp(w)) { i += words[i + 1] === "&" ? 3 : 2; continue; }
    if (isReadOp(w) || isHereOp(w)) { i += 2; continue; }
    if (ASSIGNMENT.test(w)) { i++; continue; }
    if (opts !== null) {
      if (w === "--") { opts = null; duration = false; i++; continue; }
      if (w.startsWith("-")) { i += opts.has(w) ? 2 : 1; continue; }
      opts = null;
      if (duration) {
        duration = false;
        if (/^\d/.test(w)) { i++; continue; }
      }
    }
    const name = posix.basename(w);
    if (!Object.hasOwn(WRAPPER_VALUES, name)) return i;
    opts = WRAPPER_VALUES[name] as ReadonlySet<string>;
    duration = name === "timeout";
    i++;
  }
  return words.length;
}

/**
 * Reasons a canonical part touches rho's config, its directory, or ~/.ssh, given where it runs. `feeds`: the part
 * is piped into one that runs what it reads (`consumesStdin`), so its words are that command's code or arguments.
 */
function protectedReasons(canon: string, cwd: string | null, prot: Protected, feeds = false, rawText?: string): string[] {
  const reasons = new Set<string>();
  let words = wordsOf(canon);
  // The verb is found past leading redirections, assignments and wrappers, never taken from a redirection's word.
  const vi = verbIndex(words);
  const verbWord = words[vi] ?? "";
  const verb = posix.basename(verbWord);
  // Quoted globs and `>` are literal to the shell, but not to a command that globs or parses them itself: a script
  // runner's code (`glob.glob('../.e*')`), `eval`, git's pathspecs. Those see them as written; awk's `>` is read below.
  if (SCRIPT_RUNNERS.test(verb)) {
    // Inline code keeps its inner quotes (`open('../.env', 'w')`): split on them, so each string literal is a word.
    words = wordsOf(unmark(canon)).flatMap((w) => w.split(/['",]+/).filter(Boolean));
  } else if (COMMAND_RUNNERS.has(verb)) {
    words = wordsOf(unmarkGlobs(canon)).flatMap((w) => w.split(/['",]+/).filter(Boolean));
  } else if (UNQUOTES_GLOBS.has(verb)) {
    words = wordsOf(unmarkGlobs(canon));
  }
  if (cwd !== null) words = words.map((w) => w.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, cwd));
  const awk = verb === "awk" || verb === "gawk" || verb === "mawk";
  if (awk) words = words.flatMap((w, k) => (k <= vi ? [w] : w.split(/['",]+/).filter(Boolean)));
  const sed = verb === "sed" || verb === "gsed";
  if (sed) {
    // Parse sed arguments from the quote-preserving tokens when available so `s|/etc/a|b|` is not split on `|`,
    // while keeping explicit `w`/`W`/`s///w` write targets and `r`/`R`/`-f` read targets.
    const sedWords = rawText !== undefined ? shellWords(rawText, true) : words;
    const sedVi = rawText !== undefined ? verbIndex(sedWords) : vi;
    const sedOps = operandIndices(sedWords, sedVi).map((idx) => sedWords[idx] as string);
    const { scripts, scriptFiles, files } = analyzeSedArgs(sedOps, -1);
    const parsed = scripts.map(parseSedScript);
    const writeTargets = parsed.flatMap((p) => p.writes);
    const readTargets = [...scriptFiles, ...parsed.flatMap((p) => p.reads)];
    const filtered: string[] = [];
    for (let k = 0; k <= vi && k < words.length; k++) filtered.push(words[k] as string);
    // Preserve options (like `-i` for inPlaceEdit) and redirections, plus extracted sed file operands.
    for (let k = vi + 1; k < words.length; k++) {
      const w = words[k] as string;
      if (isWriteOp(w) || isReadOp(w) || isHereOp(w)) {
        filtered.push(w);
        if (k + 1 < words.length) {
          filtered.push(words[++k] as string);
          if (words[k] === "&" && k + 1 < words.length) filtered.push(words[++k] as string);
        }
        continue;
      }
      if (w.startsWith("-") && w !== "-") {
        if (/^-[a-zA-Z]*i/.test(w) || w.startsWith("--in-place")) filtered.push(w);
        if ((w === "-e" || w === "--expression" || w === "-f" || w === "--file" || w === "-l" || w === "--line-length" || /^-[^i]*[efl]$/.test(w)) && k + 1 < words.length) k++;
      }
    }
    for (const f of files) filtered.push(cwd !== null ? f.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, cwd) : f);
    for (const wt of writeTargets) filtered.push(">", cwd !== null ? wt.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, cwd) : wt);
    for (const rt of readTargets) filtered.push("<", cwd !== null ? rt.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, cwd) : rt);
    words = filtered;
  }
  const baseNames = new Set(prot.files.map((f) => posix.basename(f)));
  const flag = (hit: Hit, writes: boolean, searches: boolean) => {
    const rw = writes ? "writes" : "reads";
    if (hit.kind === "file") reasons.add(`${rw} rho's config (${hit.name})`);
    else if (hit.kind === "under") reasons.add(`${rw} rho's config (${hit.rel})`);
    else if (hit.kind === "dir") {
      if (writes && verb !== "mkdir") reasons.add("writes rho's config directory");
      else if (!NAMES_ONLY.has(verb)) reasons.add("reads rho's config directory");
    } else if (hit.kind === "ssh") {
      if (writes) reasons.add("writes ~/.ssh");
    } else if (hit.kind === "ancestor" && searches) reasons.add("reads rho's config directory");
  };
  // `cp -a` copies recursively too.
  const archive = (t: string) => verb === "cp" && (/^-[a-zA-Z]*a/.test(t) || t === "--archive");
  const searches =
    SEARCHERS.has(verb) ||
    (RECURSIVE_WITH_FLAG.has(verb) && words.some((t) => recursiveFlag(t) || archive(t))) ||
    (verb === "find" && words.some((t) => /^-(?:exec|execdir|ok|okdir)$/.test(t)));
  const scriptIdx = scriptWord(words, vi, verb);
  const awkProg = awk ? awkProgramText(wordsOf(unmark(canon)), vi) : undefined;
  const awkExecutes = awkProg !== undefined && extractAwkCommands(awkProg).executes;
  const readOnly = !feeds && strictlyReadOnly(verb, words, awkExecutes);
  // The content writes a memory file stays exempt for: a redirect onto it, tee, or an in-place edit.
  const contentWriter = verb === "tee" || inPlaceEdit(words, vi, verb);
  /** `wrapper`: a path in a wrapper's option before the verb (`env -C`, `sudo -D`), which counts as a write. */
  const seen: { idx: number; path: string; op: "write" | "read" | null; wrapper: boolean }[] = [];
  let next: "write" | "read" | "skip" | null = null;
  words.forEach((word, idx) => {
    // An awk program's `print > "file"` writes the file: its quoted `>` is the operator, its target the next word.
    let awkWrite = false;
    if (awk && idx > vi && word.includes(GT)) {
      const tail = word.slice(word.lastIndexOf(GT) + 1).replace(/[};)]+$/, "");
      if (tail === "") return void (next = "write");
      if (/^\d/.test(tail)) return; // a comparison: `$1>5`
      word = tail;
      awkWrite = true;
    }
    if (isWriteOp(word)) return void (next = "write");
    if (isReadOp(word)) return void (next = "read");
    // A heredoc's delimiter is skipped; a here-string's words are the command's input and are scanned.
    if (isHereOp(word)) return void (next = isHereString(word) ? null : "skip");
    const op = awkWrite ? "write" : next;
    next = null;
    if (op === "skip" || idx === vi) return;
    // `>& file` names the file after the `&`; `2>&1` and `>&-` name a descriptor, not a file.
    if (op !== null && word === "&") return void (next = op);
    if (op !== null && /^&\d*-?$/.test(word)) return;
    if (awk && op === "write") word = word.replace(/[};)]+$/, "");
    const before = words.slice(0, idx);
    const writesByVerb =
      before.some((w) => WRITE_VERBS.has(posix.basename(w))) ||
      (before.some((w) => /^-[a-zA-Z]*i/.test(w)) && ["sed", "perl", "ruby"].includes(verb)) ||
      (verb === "dd" && word.startsWith("of="));
    const writes = op === "write" || writesByVerb;
    const cands = [word];
    const eq = word.indexOf("=");
    if (eq > 0) cands.push(word.slice(eq + 1));
    // v2's install paths: every path the word could name, judged once the whole part is known. Before the verb:
    // a redirection's target, an assignment's value, and a wrapper option's path (`env -C`, `--chdir=`).
    const push = (text: string, wrapper: boolean) => {
      for (const path of wordPaths(text, cwd, prot.home)) seen.push({ idx, path, op, wrapper });
    };
    if (idx > vi || op !== null) push(word, false);
    else if (ASSIGNMENT.test(word)) push(word.slice(word.indexOf("=") + 1), false);
    else if (/[/=~]/.test(word)) push(word, true);
    for (const cand of cands) {
      const clean = cand.replace(/^&/, "");
      const expanded = clean.includes("{") ? expandBraces(clean) : [clean];
      const alts = expanded ?? [clean];
      for (const alt of alts) {
        const path = resolveWord(alt, cwd);
        if (path === null) {
          // Relative to a directory nobody knows (after a `cd` to something dynamic): a protected file's own name.
          if (cwd === null && !alt.startsWith("-") && !alt.startsWith("/")) {
            const hit = [...baseNames].find((n) => (GLOB.test(alt) ? globRe(alt).test(n) : alt === n));
            if (hit) flag({ kind: "file", name: hit }, writes, false);
          }
          continue;
        }
        // Brace overflow or a glob paired with `..` (where posix.resolve collapses `*/..` or `**/..` before classify): never exempt via inTree.
        const unsafeGlob = expanded === null || (alt.split("/").includes("..") && GLOB.test(alt));
        for (const hit of classify(path, prot, unsafeGlob)) flag(hit, writes, searches);
      }
    }
  });
  // An `ln`'s relative target is resolved against the link's own directory too, where the kernel resolves it.
  if (verb === "ln") for (const t of lnTargets(words, vi, cwd)) seen.push({ idx: t.idx, path: t.path, op: null, wrapper: false });
  const exemptOk = (e: (typeof seen)[number]) => e.op === "write" || (e.op === null && e.idx > vi && contentWriter);
  // A script run is not a write, unless something else in the command lands under a root too.
  const rootIdx = new Set(seen.filter((e) => installReasons(e.path, true, false, prot, exemptOk(e)).length > 0).map((e) => e.idx));
  const scriptRun = scriptIdx >= 0 && [...rootIdx].every((i) => i === scriptIdx);
  for (const e of seen) {
    const writes = e.op === "write" || (e.op !== "read" && (e.wrapper || (!readOnly && !(scriptRun && e.idx === scriptIdx))));
    for (const r of installReasons(e.path, writes, searches, prot, exemptOk(e))) reasons.add(r);
  }
  // After a `cd` into rho's config directory or ~/.ssh, a command that is not just naming things works there.
  if (cwd !== null && verb !== "" && !NAMES_ONLY.has(verb)) {
    const writes = WRITE_VERBS.has(verb) || words.some((w) => isWriteOp(w));
    if (!prot.trees.some((t) => cwd === t || cwd.startsWith(`${t}/`)) && prot.dirs.some((d) => cwd === d || cwd.startsWith(`${d}/`))) {
      reasons.add(writes ? "writes rho's config directory" : "reads rho's config directory");
    }
    if (prot.ssh !== null && (cwd === prot.ssh || cwd.startsWith(`${prot.ssh}/`))) {
      reasons.add(writes ? "writes ~/.ssh" : "reads ~/.ssh");
    }
  }
  // A command with no named destination, run from inside an always-ask part of the agent dir, writes there.
  if (cwd !== null && writesIntoCwd(words, vi, verb, verbWord)) {
    const within = (root: string | null) => root !== null && (cwd === root || cwd.startsWith(`${root}/`));
    if (within(prot.agentDir) && !within(prot.skillsDir)) reasons.add("writes rho's agent directory");
  }
  // Dynamic (non-exact) `${HOME...}` expansions paired with a path (`${HOME%/*}/o/.config/rho/.env`) could resolve
  // to a protected file depending on the home path; test them with `**` via `classify` (without passing bare `**`).
  if (rawText !== undefined && rawText.includes("${HOME")) {
    for (const rw of shellWords(rawText, true)) {
      if (!rw.includes("/") || !/\$\{HOME/.test(rw)) continue;
      let expanded = replaceHomeVars(rw, prot.home, true);
      if (expanded === rw || expanded === "**") continue;
      if (expanded.startsWith("**/")) expanded = `/${expanded}`;
      const p = resolveWord(expanded, cwd);
      if (p !== null) {
        const w = words.some((x) => WRITE_VERBS.has(posix.basename(x))) || words.some(isWriteOp);
        for (const hit of classify(p, prot, true)) flag(hit, w, searches);
      }
    }
  }
  // A write reason already says more than a read reason for the same file.
  if ([...reasons].some((r) => r.startsWith("writes rho's config"))) {
    for (const r of [...reasons]) if (r.startsWith("reads rho's config (")) reasons.delete(r);
  }
  return [...reasons];
}

/** `cd -`, `popd`, a bare `pushd` or `pushd +N`: back to a directory the command was in before. */
const BACK = Symbol("back");

/** The directory a `cd`/`pushd`/`popd` part moves to: null when it cannot be known, BACK for an earlier one, undefined when it is no cd. */
function cdTarget(canon: string, cwd: string | null, home: string): string | null | typeof BACK | undefined {
  const words = shellWords(normalizeCommand(canon));
  const verb = posix.basename(words[0] ?? "");
  if (verb === "popd") return BACK;
  if (verb !== "cd" && verb !== "pushd") return undefined;
  const operand = words.slice(1).find((w) => !w.startsWith("-") || w === "-");
  if (operand === undefined) return verb === "pushd" ? BACK : home === "" ? null : home;
  if (operand === "-" || /^[+-]\d+$/.test(operand)) return BACK;
  if (/[$`(]/.test(operand)) return null;
  return resolveWord(normalizeOperand(operand), cwd);
}

/** The words after a `cd`/`pushd`: where a target nobody can know (`$(…)`, backticks, `$VAR`) comes from. */
function cdOperandWords(canon: string): string[] {
  const rest = normalizeCommand(canon).replace(/^\S+/, "");
  return /[$`(]/.test(rest) ? wordsOf(rest) : [];
}

/** At most this many directories are tracked; past it the install roots and rho's own directories join the set. */
const MAX_CWDS = 64;

const KILL_RHO = (pid: number) => [
  `\\b(?:pkill|killall)\\b${NOT_SEP}*\\brho\\b`,
  `\\bkill\\b${NOT_SEP}*\\s-?${pid}(?!\\w)`,
  `\\bkill\\b${NOT_SEP}*?(?:\\$\\(|\`)[^)\`]*\\brho\\b`,
  `\\bkill\\b${NOT_SEP}*\\s-1(?=\\s|$|['"])`,
  `\\bkill\\b${NOT_SEP}*\\$\\{?PPID\\}?(?![\\w])`,
  `\\bsystemctl\\b${NOT_SEP}*\\b(?:stop|kill|restart)\\b${NOT_SEP}*\\brho\\b`,
];

/** A path to some process's environment: `/proc/self/environ`, `/proc/$PPID/environ`, `/proc/1234/environ`, a glob over the pids. */
const PROC_ENVIRON = /\/proc\/[^\s'"|;&<>]*\/environ(?![\w.-])/;

/** Whether a `sed`/`gsed` command writes (via `-i`, `w`, `W`, or `s///w`) to a resolved path outside the workspace/data trees. */
function sedWritesOutsideWorkspace(rawText: string, cwd: string | null, prot: Protected): boolean {
  if (prot.trees.length === 0) return false;
  const words = shellWords(rawText, true);
  const { vi, verb } = effectiveVerb(words);
  if (verb !== "sed" && verb !== "gsed") return false;
  const operands = operandIndices(words, vi).map((idx) => words[idx] as string);
  const { inPlace, scripts, files } = analyzeSedArgs(operands, -1);
  const targets = [...(inPlace ? files : []), ...scripts.flatMap((s) => parseSedScript(s).writes)];
  for (const raw of targets) {
    const withPwd = cwd !== null ? raw.replace(/\$\{PWD\}|\$PWD(?![A-Za-z0-9_])/g, cwd) : raw;
    for (const p of wordPaths(withPwd, cwd, prot.home, prot.agentDir ?? undefined)) {
      if (p === "/dev/null" || p === "/dev/stdout" || p === "/dev/stderr" || p === "/dev/tty") continue;
      if (isEtcPath(p)) continue;
      // Scratch is a working tree for sed too: a scratch file is disposable.
      if (prot.scratch.length > 0 && underScratch(prot.resolve(p), prot.scratch)) continue;
      if (prot.agentExempt.includes(p)) continue;
      if (prot.mcpJson !== null && p === prot.mcpJson) continue;
      if (inTree(p, GLOB.test(p), p, prot.trees)) continue;
      return true;
    }
  }
  return false;
}

/** Analyze a shell command: its parts with reasons, and the hard limits it hits. */
export function analyzeCommand(command: string, env: ShellEnv): CommandAnalysis {
  const ast = scanAst(command);
  const raw = ast.parts;
  const parseError = ast.parseError;
  const texts = raw.map((p) => stripWrappers(p.text));
  const canons = raw.map((p) => canonical(p.text, env));
  const marked = raw.map((p) => canonical(p.text, env, true));
  const parts = raw.map((p, i) => ({
    text: texts[i] as string,
    reasons: partReasons(raw, texts, canons, i, env),
    substitution: p.substitution ?? /\$\(|`|[<>]\(/.test(p.text),
  }));
  const never = new Set<string>();
  const alwaysAsk = new Set<string>();
  const stops = KILL_RHO(env.rhoPid).map((re) => new RegExp(re));

  // Lexical hard limits run on the whole command (a fork bomb spans separators) and on every part, as written
  // and as the shell would see it.
  for (const text of [command, canonical(command, env), ...texts, ...canons]) {
    // /proc/<pid>/environ holds every variable rho was started with, provider keys included.
    if (PROC_ENVIRON.test(text)) alwaysAsk.add("reads a process environment");
    for (const r of neverReasons(text)) never.add(r);
    if (stops.some((re) => re.test(text))) alwaysAsk.add("stops or kills rho");
  }

  // Path-aware limits walk the commands in order, tracking the directory a `cd` has moved to.
  const dirs = [...new Set(env.protectedFiles.map((f) => posix.dirname(f)))];
  // A tree that holds a config directory is no exemption for it.
  const trees = [env.workspace, env.dataDir]
    .filter((t): t is string => t !== undefined && t !== "")
    .map((t) => posix.resolve(t))
    .filter((t) => !dirs.some((d) => t === "/" || d === t || d.startsWith(`${t}/`)));
  const agentDir = env.agentDir ?? null;
  const prot: Protected = {
    files: env.protectedFiles, dirs, trees, ssh: env.home === "" ? null : `${env.home}/.ssh`,
    agentDir,
    skillsDir: agentDir ? posix.join(agentDir, "skills") : null,
    mcpJson: agentDir ? posix.join(agentDir, "mcp.json") : null,
    agentExempt: env.agentExempt ?? [], credentials: env.credentialFiles ?? [], home: env.home,
    scratch: (env.scratchDirs ?? []).map((d) => posix.resolve(d)).filter((d) => d !== "/"),
    tmpDir: env.tmpDir,
    resolve: env.resolvePath ?? ((p) => p),
  };
  // The cwd tracker fails closed: it keeps every directory the command may be in. A `cd` never replaces the set,
  // since one that runs can still fail (`cd /nonexistent`, `cd ''`, `cd ~nobody`) and leave the shell where it was:
  // every `cd`, `pushd`, `popd` and `cd -` adds to it, and one in a heredoc's body changes nothing. Every check runs
  // against every directory in the set.
  let cwds: (string | null)[] = [env.workspace !== undefined ? posix.resolve(env.workspace) : null];
  const history = new Set(cwds);
  const fallback = [prot.agentDir, ...dirs, prot.ssh].filter((d): d is string => d !== null);
  // Every text of the command: each part as written and as the shell sees it, and every substitution body in it.
  const nestedTexts = raw.flatMap((p) => nestedParts(p.text));
  const nestedCanons = nestedTexts.map((t) => canonical(t, env));
  const allCanons = [...canons, ...nestedCanons];
  // The cd and pushd operands anywhere in the command (behind control flow too), as the shell would see them.
  const cdWords = [...allCanons, ...allCanons.flatMap((c) => flowCommands(c))].flatMap((c) => {
    const w = shellWords(normalizeCommand(c));
    const verb = posix.basename(w[0] ?? "");
    return verb === "cd" || verb === "pushd" ? w.slice(1).filter((x) => !x.startsWith("-")) : [];
  });
  // Past MAX_CWDS the directories past the cut are dropped. The roots join only when one is reachable: the set holds a
  // directory under a root, or a cd word could lead toward one (an absolute path under or above a root, or a relative
  // one naming a segment of a root's path; `cd a; make; cd ..` names none).
  const rootSegments = new Set(fallback.flatMap((r) => r.split("/").filter((x) => x !== "")));
  const towardRoot = (w: string) => {
    if (/[$`(]/.test(w)) return false; // an unknown target: nearRoot decides it
    const word = normalizeOperand(w);
    if (word.startsWith("/")) return fallback.some((r) => { const x = reach(posix.normalize(word), r); return x.under || x.ancestor; });
    return word.split("/").some((seg) => seg !== "" && seg !== "." && seg !== ".." && (rootSegments.has(seg) || GLOB.test(seg)));
  };
  const rootReachable = (dirs: (string | null)[]) =>
    dirs.some((d) => d !== null && fallback.some((r) => reach(d, r).under)) || cdWords.some(towardRoot);
  const settle = (next: (string | null)[]) => {
    const unique = [...new Set(next)];
    if (unique.length <= MAX_CWDS) cwds = unique;
    else cwds = rootReachable(unique) ? [...new Set([...fallback, ...unique.slice(0, MAX_CWDS)])] : unique.slice(0, MAX_CWDS);
    for (const c of cwds) history.add(c);
  };
  // A target nobody can know lands near a root when any text anywhere in the command names a root or an ancestor of
  // one: every part as written and canonical, every substitution body, every assignment value (`printf -v NAME` and
  // `read NAME <<<` assign too): `cd "$(echo <root>)"`, `D=<root>; cd "$D"`, `D="$(echo <root>)"; cd "$D"`.
  // Then the roots join the set.
  const assigned = allCanons.flatMap((c) => {
    const w = wordsOf(c);
    const values = w.filter((x) => ASSIGNMENT.test(x)).map((x) => x.slice(x.indexOf("=") + 1));
    if (w[0] === "printf" && w[1] === "-v") values.push(...w.slice(3));
    if (w[0] === "read") {
      const at = w.findIndex((x) => isHereString(x));
      if (at >= 0) values.push(...w.slice(at + 1));
    }
    return values;
  });
  const mentioned = [
    ...assigned,
    ...allCanons.flatMap((c) => wordsOf(c)),
    // Before canonicalisation: the raw text with its quotes and escapes dropped, substitutions kept whole.
    ...[command, ...raw.map((p) => p.text), ...nestedTexts].flatMap((t) => wordsOf(t.replace(/["'\\]/g, ""))),
  ];
  // A cd operand ending in `/` straight after `}`, `)`, a backtick or `:` (`cd ${Y}/`, `cd "$(x)"/`, `cd x:/`) is a
  // `/`: whatever the expansion holds, the shell lands at the root or below it.
  for (const w of cdWords) if (/[})`:]\/+$/.test(w)) mentioned.push("/");
  const nearRoot = (words: string[], c: string | null) =>
    [...words, ...mentioned].some((w) => mentionPaths(w, c, env.home, env.agentDir, env.ownerVars).some((p) => fallback.some((r) => { const x = reach(p, r); return x.under || x.ancestor; })));
  let chain = false; // an earlier part of this pipeline names `/`, home or an ancestor
  // A part right after a `cd` into scratch may be judged in that directory, since the cd is what puts it there.
  // The initial directory still counts on its own unless a directory outside scratch was ever entered: then the
  // shell may be somewhere else, and every tracked directory must agree.
  let landedInScratch = false;
  let enteredNonScratch = false;
  // A part feeds a later one in its pipeline that runs what it reads (`echo … | bash`, `… | xargs cp …`); a heredoc's
  // body feeds the command its `<<` belongs to (`bash <<EOF`), or what that command is piped into.
  const isPipe = (i: number) => /^\|&?$/.test(raw[i]?.sep ?? "");
  const feeds: boolean[] = raw.map(() => false);
  for (let i = raw.length - 2; i >= 0; i--) feeds[i] = isPipe(i + 1) && (feeds[i + 1] === true || consumesStdin(canons[i + 1] as string));
  raw.forEach((p, i) => {
    if (p.body !== undefined) feeds[i] = feeds[i] === true || feeds[p.body] === true || consumesStdin(canons[p.body] as string);
  });
  raw.forEach((p, i) => {
    const piped = /^\|&?$/.test(p.sep);
    // Only an unbroken `&&` chain promises the part runs where the earlier `cd` put it; any other separator
    // may leave the shell in the original directory when that `cd` failed.
    if (p.sep.trim() !== "&&") landedInScratch = false;
    const units = [
      ...nestedParts(p.text).map((t) => ({ raw: t, canon: canonical(t, env), marked: canonical(t, env, true), top: false })),
      { raw: p.text, canon: canons[i] as string, marked: marked[i] as string, top: true },
    ];
    for (const u of units) {
      for (const c of cwds) {
        for (const r of deletionReasons(u.canon, c, env.home, u.top && piped && chain)) never.add(r);
        for (const r of protectedReasons(u.marked, c, prot, u.top && feeds[i] === true, u.raw)) alwaysAsk.add(r);
        if (sedWritesOutsideWorkspace(u.raw, c, prot) && !parts[i]!.reasons.includes("write outside the workspace")) {
          parts[i]!.reasons.push("write outside the workspace");
        }
      }
      // A part whose deletion operands resolve inside scratch from every directory it may run in loses those
      // reasons. Only a scratch landing with no directory outside it entered lets the pre-cd directory be
      // ignored; anything nested or substituted stays fail-closed, since its paths are not resolved here.
      if (prot.scratch.length > 0 && !parts[i]!.substitution && units.length === 1) {
        const scoped = landedInScratch && !enteredNonScratch
          ? cwds.filter((c) => c !== null && underScratch(prot.resolve(c), prot.scratch))
          : cwds;
        const drop = DELETE_REASONS.filter((reason) =>
          parts[i]!.reasons.includes(reason) && scoped.length > 0 && scoped.every((c) => deletionInsideScratch(u.canon, reason, c, prot)));
        if (drop.length > 0) parts[i]!.reasons = parts[i]!.reasons.filter((r) => !drop.some((d) => d === r));
      }
      // A `cd` behind a control-flow keyword (`then cd x`, `a) cd x`), or in a nested part, may not run at the
      // top level: it adds nothing to the scratch landing and invalidates it.
      const direct = p.body === undefined && cdTarget(u.canon, null, env.home) !== undefined;
      const cd = direct ? u.canon : p.body !== undefined ? undefined : flowCommands(u.canon).find((f) => cdTarget(f, null, env.home) !== undefined);
      if (cd !== undefined) {
        const targets = cwds.flatMap((c) => {
          const t = cdTarget(cd, c, env.home);
          if (t === null) return nearRoot(cdOperandWords(cd), c) ? [null, ...fallback] : [null];
          return t === BACK ? [...history] : t === undefined ? [] : [t];
        });
        if (u.top && direct) {
          const inside = (t: string | null) => t !== null && underScratch(prot.resolve(t), prot.scratch);
          landedInScratch = targets.length > 0 && targets.every(inside);
          if (!landedInScratch) enteredNonScratch = true;
        } else {
          landedInScratch = false;
          enteredNonScratch = true;
        }
        settle([...cwds, ...targets]);
      }
      if (u.top) {
        const names = wordsOf(u.canon).slice(1).map(normalizeOperand);
        const roots = names.some((w) => cwds.some((c) => isRootOrHome(w, c, env.home)));
        chain = piped ? chain || roots : roots;
      }
    }
  });
  const inner = raw.flatMap((p) => nestedParts(p.text));
  const nested = [...inner, ...[...raw.map((p) => p.text), ...inner].flatMap((t) => flowCommands(t))].map(stripWrappers);
  return { never: [...never], alwaysAsk: [...alwaysAsk], parts, nested, parseError };
}
