/**
 * Shell command analysis for approval: splits a command into parts, strips
 * wrappers, and flags dangerous patterns and hard limits. Pure; no I/O.
 */

import { posix } from "node:path";

/** What the analysis needs to know about the machine rho runs on. */
export interface ShellEnv {
  home: string;
  protectedFiles: readonly string[];
  rhoPid: number;
  /** The directory relative paths resolve against; without it a relative operand is not resolved. */
  workspace?: string;
  /** v2's always-ask installs: writes under the agent dir's skills/, and mcp.json reads and writes. */
  skillsDir?: string;
  mcpJson?: string;
  /** The agent dir (writes anywhere under it ask) and `~/.agents` (pi loads skills from it). */
  agentDir?: string;
  homeAgents?: string;
  /** Paths under the agent dir exempt from its always-ask (the memory files). */
  agentExempt?: readonly string[];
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
   * The commands inside substitutions, `sh -c` bodies, `if`/`while`/`for`/`case` bodies and `xargs`, wrappers
   * stripped: extra parts for deny and ask rules.
   */
  nested: string[];
}

interface RawPart {
  text: string;
  /** The separator in front of this part ("" for the first). */
  sep: string;
}

/** Scan a command into parts; never splits inside quotes, `$(…)`, `<(…)`, `>(…)`, backticks or after a backslash. */
function scan(command: string): RawPart[] {
  const out: RawPart[] = [];
  let cur = "";
  let sep = "";
  let quote: string | null = null;
  let depth = 0;
  let tick = false;
  const flush = (next: string) => {
    if (cur.trim()) out.push({ text: cur.trim(), sep });
    cur = "";
    sep = next;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i] as string;
    if (c === "\\" && quote !== "'") {
      cur += c + (command[i + 1] ?? "");
      i++;
    } else if (quote) {
      cur += c;
      if (c === quote) quote = null;
    } else if (depth > 0) {
      cur += c;
      if (c === "'" || c === '"') quote = c;
      else if (c === "(") depth++;
      else if (c === ")") depth--;
    } else if (tick) {
      cur += c;
      if (c === "`") tick = false;
    } else if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === "`") {
      tick = true;
      cur += c;
    } else if ((c === "$" || c === "<" || c === ">") && command[i + 1] === "(") {
      depth = 1;
      cur += `${c}(`;
      i++;
    } else if (c === "\n" || c === ";") {
      flush(c);
    } else if (c === "|") {
      const next = command[i + 1];
      const op = next === "&" ? "|&" : next === "|" ? "||" : "|";
      i += op.length - 1;
      flush(op);
    } else if (c === "&") {
      if (command[i + 1] === "&") {
        i++;
        flush("&&");
      } else if (command[i - 1] === ">" || command[i - 1] === "<" || command[i + 1] === ">") {
        cur += c; // redirection: 2>&1, &>, >&
      } else {
        flush("&");
      }
    } else {
      cur += c;
    }
  }
  flush("");
  return out;
}

/** Split a command on unquoted `&&`, `||`, `;`, `|`, `|&`, `&` and newlines. */
export function splitCommand(command: string): string[] {
  return scan(command).map((p) => p.text);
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

/**
 * Drops quotes and backslashes, expands `$HOME`, `${HOME}` and `~`/`~user` to the home directory, turns an
 * unquoted `$IFS` into a space, and collapses `//` and `/./`. Lexical only; it can never be complete (ADR 0002).
 */
function canonical(text: string, home: string): string {
  let out = "";
  let q: string | null = null;
  const atWordStart = () => out === "" || /[\s=:(<>|;&`]$/.test(out);
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (q === "'") {
      if (c === "'") q = null;
      else out += c;
      continue;
    }
    if (c === "\\") {
      const n = text[i + 1];
      if (n !== undefined && n !== "\n") out += n;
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
    if (c === "$") {
      const rest = text.slice(i);
      const h = home === "" ? null : /^\$\{HOME\}|^\$HOME(?![A-Za-z0-9_])/.exec(rest);
      if (h) {
        out += home;
        i += h[0].length - 1;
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
    out += c;
  }
  return out.replace(/\/{2,}/g, "/").replace(/\/(?:\.\/)+/g, "/");
}

/** The words of `text` with quotes removed; no expansion. */
function shellWords(text: string): string[] {
  const words: string[] = [];
  let cur = "";
  let has = false;
  let q: string | null = null;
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
      if (has) words.push(cur);
      cur = "";
      has = false;
    } else {
      cur += c;
      has = true;
    }
  }
  if (has) words.push(cur);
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

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

/** The bodies of `$(…)`, backticks, `<(…)`, `>(…)`, `sh -c '…'` and `eval …` inside one part. */
function nestedBodies(text: string): string[] {
  const out: string[] = [];
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (c === "\\" && q !== "'") i++;
    else if (q === "'") {
      if (c === "'") q = null;
    } else if (c === "'" && q === null) q = "'";
    else if (c === '"') q = q === '"' ? null : '"';
    else if ((c === "$" || c === "<" || c === ">") && text[i + 1] === "(") {
      const end = matchParen(text, i + 1);
      out.push(text.slice(i + 2, end));
      i = end; // nestedParts scans the body again
    } else if (c === "`") {
      const end = text.indexOf("`", i + 1);
      out.push(text.slice(i + 1, end === -1 ? text.length : end));
      if (end === -1) break;
      i = end;
    }
  }
  const words = shellWords(text);
  words.forEach((w, k) => {
    const name = w.slice(w.lastIndexOf("/") + 1);
    if (name === "eval") out.push(words.slice(k + 1).join(" "));
    else if (SHELLS.has(name)) {
      for (let j = k + 1; j < words.length && (words[j] as string).startsWith("-"); j++) {
        if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(words[j] as string)) {
          if (words[j + 1] !== undefined) out.push(words[j + 1] as string);
          break;
        }
      }
    }
  });
  return out;
}

/** Every command nested inside `text`, recursively (to a fixed depth), as raw part texts. */
function nestedParts(text: string, depth = 0): string[] {
  if (depth >= 4) return [];
  const out: string[] = [];
  for (const body of nestedBodies(text)) {
    for (const p of scan(body)) {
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
const INTERPRETERS = "(?:sh|bash|zsh|dash|python3?|perl|ruby|node)";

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
    new RegExp(`(?:>>?|\\btee\\b(?:\\s+-\\S+)*|\\bof=)\\s*['"]?/dev/${DISK}`),
  ],
  [
    "write into /etc",
    new RegExp(
      [
        `>>?\\s*${ETC}`,
        `\\btee\\b${NOT_SEP}*?\\s${ETC}`,
        `\\b(?:cp|mv|install|ln|rsync|rm|chmod|chown|truncate)\\b${NOT_SEP}*?\\s${ETC}`,
        `\\bsed\\b${NOT_SEP}*?\\s(?:-[a-zA-Z]*i\\S*|--in-place\\S*)${NOT_SEP}*?\\s${ETC}`,
      ].join("|"),
    ),
  ],
  [
    "inline interpreter script",
    new RegExp(
      [
        `\\bpython3?\\b(?:\\s+-\\S+)*?\\s+-c\\b`,
        `\\bperl\\b(?:\\s+-\\S+)*?\\s+-e\\b`,
        `\\bruby\\b(?:\\s+-\\S+)*?\\s+-e\\b`,
        `\\bnode\\b(?:\\s+-\\S+)*?\\s+(?:-e|--eval)\\b`,
        `\\bbun\\b(?:\\s+-\\S+)*?\\s+-e\\b`,
        `\\bdeno\\s+eval\\b`,
        `\\bphp\\b(?:\\s+-\\S+)*?\\s+-r\\b`,
        `\\b(?:sh|bash|zsh)\\b(?:\\s+-\\S+)*?\\s+-[a-zA-Z]*c\\b`,
        `\\beval\\s`,
        `\\b(?:${INTERPRETERS}|bun|deno|php)\\b[^|;&<\\n]*<<-?\\s*['"]?\\w`,
      ].join("|"),
    ),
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
const READS_STDIN = new RegExp(`^(?:sudo\\s+(?:-\\S+\\s+)*)?${INTERPRETERS}(?:\\s+-\\S*)*$`);

function partReasons(parts: RawPart[], texts: string[], canons: string[], i: number): string[] {
  const text = texts[i] as string;
  const canon = canons[i] as string;
  const reasons = PART_PATTERNS.filter(([, re]) => re.test(text) || re.test(canon)).map(([reason]) => reason);
  if (hasDeleteWithoutWhere(text)) reasons.push("SQL DELETE without WHERE");
  if (PROCESS_SUBSTITUTED_DOWNLOAD.test(text)) reasons.push("download piped to a shell");
  else if (READS_STDIN.test(text)) {
    for (let j = i; j > 0 && /^\|&?$/.test((parts[j] as RawPart).sep); j--) {
      if (DOWNLOADER.test(texts[j - 1] as string)) {
        reasons.push("download piped to a shell");
        break;
      }
    }
  }
  return reasons;
}

// --- Paths ------------------------------------------------------------------------------------------------

const GLOB = /[*?[]|\{[^}]*,[^}]*\}/;
const BARE_GLOB = /^(?:\.?\*+|\.\[!\.\]\*|\.\.\?\*)$/;

/** A shell glob as a regex; `*` also matches a leading dot, so the check fails closed. */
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
        re += `[${body.replace(/\\/g, "\\\\")}]`;
        i = end;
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
  return new RegExp(`^${re}$`);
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

const FORK_BOMB = /([^\s(){}|&;]+)\s*\(\)\s*\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;?\s*\1/;
const FORK_BOMB_KEYWORD = /\bfunction\s+([^\s(){}|&;]+)\s*(?:\(\)\s*)?\{\s*\1\s*\|\s*\1\s*&\s*;?\s*\}\s*;?\s*\1/;

function neverReasons(text: string): string[] {
  const reasons: string[] = [];
  if (FORK_BOMB.test(text) || FORK_BOMB_KEYWORD.test(text)) reasons.push("fork bomb");
  if (
    new RegExp(`\\bmkfs\\S*${NOT_SEP}*\\s['"]?/dev/`).test(text) ||
    new RegExp(`\\bdd\\b${NOT_SEP}*\\sof=['"]?${BLOCK_DEV}`).test(text) ||
    new RegExp(`>>?\\s*['"]?${BLOCK_DEV}`).test(text) ||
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
  ssh: string | null;
  /** v2's always-ask install paths: the agent dir's skills/ and mcp.json. */
  skillsDir: string | null;
  mcpJson: string | null;
  agentDir: string | null;
  homeAgents: string | null;
  /** Files under the agent dir that keep their ordinary treatment (the memory files). */
  agentExempt: readonly string[];
  home: string;
}

/** Strictly read-only commands: a path they are given is read, never written (a redirect still writes). */
const READ_ONLY_VERBS = new Set([
  "cat", "less", "more", "head", "tail", "ls", "stat", "file", "wc", "du", "diff", "cmp", "grep", "egrep", "fgrep", "rg", "ag", "ack", "jq",
  "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "find",
  "cd", "pushd", "popd", "pwd", "echo", "printf", "test", "[", "[[", "true", ":", "realpath", "dirname", "basename", "readlink",
]);
const SCRIPT_RUNNERS = /^(?:python[\d.]*|node|nodejs|bun|deno|bash|sh|zsh|dash|ruby|perl|php|lua|tsx|ts-node|uv)$/;
/** Commands whose destination, when none is named, is the directory they run in. */
const IMPLICIT_CWD = new Set(["git", "npm", "pnpm", "yarn", "pip", "pip3", "uv", "tar", "unzip", "wget", "curl"]);

const isOption = (w: string) => w.startsWith("-") && w !== "-";

/** Whether a verb, given its words, only reads. A find that executes, deletes or writes does not. */
function strictlyReadOnly(verb: string, words: string[]): boolean {
  if (!READ_ONLY_VERBS.has(verb)) return false;
  return !(verb === "find" && words.some((t) => /^-(?:exec|execdir|ok|okdir|delete|fprint\w*|fls)$/.test(t)));
}

const BUN_INSTALLERS = new Set(["add", "i", "install", "build", "x", "create", "link", "pm", "remove", "rm", "update", "upgrade", "init", "patch", "publish", "unlink"]);
const DENO_INSTALLERS = new Set(["compile", "install", "add", "remove", "uninstall", "upgrade", "init", "bundle", "publish"]);
const UV_INSTALLERS = new Set(["pip", "add", "sync", "remove", "tool", "venv", "init", "lock", "build", "publish", "python", "cache"]);

/**
 * The word index of the script an interpreter runs (or 0 for a directly executed argv[0]); -1 when the part
 * runs no plain script: inline code, an installer or builder form, an in-place edit, or not a script run at all.
 */
function scriptWord(words: string[], vi: number, verb: string): number {
  if ((words[0] ?? "").includes("/") && vi === 0) return 0;
  if (!SCRIPT_RUNNERS.test(verb)) return -1;
  const args: number[] = [];
  let skip = false;
  for (let i = vi + 1; i < words.length; i++) {
    const w = words[i] as string;
    if (isWriteOp(w) || isReadOp(w) || isHereOp(w)) { skip = true; continue; }
    if (skip) { skip = false; continue; }
    args.push(i);
  }
  const flags = args.map((i) => words[i] as string).filter((w) => w.startsWith("-"));
  if (flags.some((f) => /^-[A-Za-z]*[ecEp]/.test(f) || /^--(?:eval|print|command)$/.test(f))) return -1;
  if ((verb === "perl" || verb === "ruby") && flags.some((f) => /^-[0adflnpsSTuUvwWxXcCEhV]*i/.test(f))) return -1;
  const plain = args.filter((i) => !isOption(words[i] as string));
  const first = words[plain[0] ?? -1];
  if (verb.startsWith("python")) {
    const m = args.findIndex((i) => /^-m/.test(words[i] as string));
    if (m >= 0) {
      const w = words[args[m] as number] as string;
      const mod = w.length > 2 ? w.slice(2) : (words[(args[m] as number) + 1] ?? "");
      if (/^(?:pip\d*|venv|zipfile|tarfile|ensurepip)$/.test(mod)) return -1;
    }
    return plain[0] ?? -1;
  }
  if (verb === "bun") {
    if (first !== undefined && BUN_INSTALLERS.has(first)) return -1;
    return first === "run" ? (plain[1] ?? -1) : (plain[0] ?? -1);
  }
  if (verb === "deno") {
    if (first !== undefined && DENO_INSTALLERS.has(first)) return -1;
    const target = first === "run" ? plain[1] : plain[0];
    if (target === undefined || /^(?:npm|jsr|https?):/.test(words[target] as string)) return -1;
    return target;
  }
  if (verb === "uv") {
    if (first !== "run") return -1;
    return plain[1] ?? -1;
  }
  return plain[0] ?? -1;
}

/** The reasons a path (a glob too) touches an always-ask install root; `writes` is whether the command changes it. */
function installReasons(path: string, writes: boolean, searches: boolean, prot: Protected): string[] {
  const glob = GLOB.test(path);
  const exempt = !glob && prot.agentExempt.includes(path);
  const re = glob ? globRe(path) : null;
  const test = (t: string) => (re ? re.test(t) : path === t);
  const prefix = glob ? path.slice(0, path.search(/[*?[{]/)) : path;
  const under = (root: string | null) => root !== null && (test(root) || prefix === root || prefix.startsWith(`${root}/`));
  const reasons: string[] = [];
  let mcp = false;
  if (prot.mcpJson !== null) {
    mcp = test(prot.mcpJson) || prefix.startsWith(`${prot.mcpJson}/`);
    const ancestor = !glob && searches && (path === "/" || prot.mcpJson.startsWith(`${path}/`));
    if (mcp || ancestor) reasons.push("reads or writes mcp.json");
  }
  if (writes && !(mcp && !glob)) {
    if (under(prot.skillsDir)) reasons.push("writes an installed skill");
    else if (!exempt && under(prot.agentDir)) reasons.push("writes rho's agent directory");
  }
  if (writes && under(prot.homeAgents)) reasons.push("writes ~/.agents, which pi loads skills from");
  return reasons;
}

/** Every path a word could name: itself, each `/`- or `~/`-started substring (option values stuck to a flag), an attached short-option value. */
function wordPaths(word: string, cwd: string | null, home: string): string[] {
  const w = home === "" ? word : word.replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home);
  const cands = new Set<string>([w]);
  const eq = w.indexOf("=");
  if (eq > 0) cands.add(w.slice(eq + 1));
  if (/^-[A-Za-z]./.test(w) && !w.startsWith("--")) cands.add(w.slice(2));
  for (let i = 1; i < w.length; i++) {
    if (w[i] === "/") cands.add(w.slice(i));
    else if (w[i] === "~" && w[i + 1] === "/" && home !== "") cands.add(`${home}${w.slice(i + 1)}`);
  }
  const out: string[] = [];
  for (const c of cands) {
    const r = resolveWord(c.replace(/^&/, ""), cwd);
    if (r !== null) out.push(r);
  }
  return out;
}

/** Whether a command with no named destination writes into the directory it runs in (git clone, tar -x, unzip, wget, npm i). */
function writesIntoCwd(verb: string, verbWord: string, words: string[]): boolean {
  if (verbWord.includes("/") || SCRIPT_RUNNERS.test(verb) || !IMPLICIT_CWD.has(verb)) return false;
  const args = words.slice(1);
  const hasAbs = (w: string) => !isOption(w) && w.startsWith("/");
  if (verb === "tar") {
    const cluster = args.find((w) => /^-?[a-zA-Z]+$/.test(w) && !w.startsWith("--")) ?? "";
    return /x/.test(cluster) && !args.some((w) => w === "-C" || w.startsWith("-C") || w.startsWith("--directory"));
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

function classify(path: string, prot: Protected): Hit[] {
  const glob = GLOB.test(path);
  const re = glob ? globRe(path) : null;
  const test = (target: string) => (re ? re.test(target) : path === target);
  const prefix = glob ? path.slice(0, path.search(/[*?[{]/)) : path;
  const hits: Hit[] = [];
  for (const f of prot.files) if (test(f)) hits.push({ kind: "file", name: posix.basename(f) });
  for (const d of prot.dirs) {
    if (test(d)) hits.push({ kind: "dir" });
    else if (prefix.startsWith(`${d}/`) && !hits.some((h) => h.kind === "file")) {
      hits.push({ kind: "under", rel: path.slice(d.length + 1) });
    } else if (!glob && path !== "/" && d.startsWith(`${path}/`)) hits.push({ kind: "ancestor" });
    else if (!glob && path === "/") hits.push({ kind: "ancestor" });
  }
  if (prot.ssh !== null && (test(prot.ssh) || prefix.startsWith(`${prot.ssh}/`))) hits.push({ kind: "ssh" });
  return hits;
}

/** The words of a canonical part, redirection operators split off. */
function wordsOf(canon: string): string[] {
  return canon
    .replace(/\$\(|[<>]\(|[()`;|]/g, " ")
    .replace(/(\d*&?>>?\|?|\d*<<<?)/g, " $1 ")
    .split(/\s+/)
    .filter(Boolean);
}

const isWriteOp = (t: string) => /^\d*&?>>?\|?$/.test(t);
const isReadOp = (t: string) => /^\d*<$/.test(t);
const isHereOp = (t: string) => /^\d*<<<?$/.test(t);

/** Reasons a canonical part touches rho's config, its directory, or ~/.ssh, given where it runs. */
function protectedReasons(canon: string, cwd: string | null, prot: Protected): string[] {
  const reasons = new Set<string>();
  const words = wordsOf(canon);
  const verbWords = shellWords(normalizeCommand(canon));
  const verb = posix.basename(verbWords[0] ?? "");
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
  const searches =
    SEARCHERS.has(verb) ||
    (RECURSIVE_WITH_FLAG.has(verb) && words.some(recursiveFlag)) ||
    (verb === "find" && words.some((t) => /^-(?:exec|execdir|ok|okdir)$/.test(t)));
  let vi = words.findIndex((w) => posix.basename(w) === verb);
  if (vi < 0) vi = 0;
  const scriptIdx = scriptWord(words, vi, verb);
  const readOnly = strictlyReadOnly(verb, words);
  const seen: { idx: number; path: string; op: "write" | "read" | null }[] = [];
  let next: "write" | "read" | "skip" | null = null;
  words.forEach((word, idx) => {
    if (isWriteOp(word)) return void (next = "write");
    if (isReadOp(word)) return void (next = "read");
    if (isHereOp(word)) return void (next = "skip");
    const op = next;
    next = null;
    if (op === "skip" || idx === 0) return;
    // `2>&1` and `>&-` name a descriptor, not a file.
    if (op === "write" && /^&\d*-?$/.test(word)) return;
    const before = words.slice(0, idx);
    const writesByVerb =
      before.some((w) => WRITE_VERBS.has(posix.basename(w))) ||
      (before.some((w) => /^-[a-zA-Z]*i/.test(w)) && ["sed", "perl", "ruby"].includes(verb)) ||
      (verb === "dd" && word.startsWith("of="));
    const writes = op === "write" || writesByVerb;
    const cands = [word];
    const eq = word.indexOf("=");
    if (eq > 0) cands.push(word.slice(eq + 1));
    // v2's install paths: every path the word could name, judged once the whole part is known.
    if (idx > vi) for (const path of wordPaths(word, cwd, prot.home)) seen.push({ idx, path, op });
    for (const cand of cands) {
      const clean = cand.replace(/^&/, "");
      const path = resolveWord(clean, cwd);
      if (path === null) {
        // Relative to a directory nobody knows (after a `cd` to something dynamic): a protected file's own name.
        if (cwd === null && !clean.startsWith("-") && !clean.startsWith("/")) {
          const hit = [...baseNames].find((n) => (GLOB.test(clean) ? globRe(clean).test(n) : clean === n));
          if (hit) flag({ kind: "file", name: hit }, writes, false);
        }
        continue;
      }
      for (const hit of classify(path, prot)) flag(hit, writes, searches);
    }
  });
  // A script run is not a write, unless something else in the command lands under a root too.
  const rootIdx = new Set(seen.filter((e) => installReasons(e.path, true, false, prot).length > 0).map((e) => e.idx));
  const scriptRun = scriptIdx >= 0 && [...rootIdx].every((i) => i === scriptIdx);
  for (const e of seen) {
    const writes = e.op === "write" || (e.op !== "read" && !readOnly && !(scriptRun && e.idx === scriptIdx));
    for (const r of installReasons(e.path, writes, searches, prot)) reasons.add(r);
  }
  // After a `cd` into rho's config directory or ~/.ssh, a command that is not just naming things works there.
  if (cwd !== null && verb !== "" && !NAMES_ONLY.has(verb)) {
    const writes = WRITE_VERBS.has(verb) || words.some((w) => isWriteOp(w));
    if (prot.dirs.some((d) => cwd === d || cwd.startsWith(`${d}/`))) {
      reasons.add(writes ? "writes rho's config directory" : "reads rho's config directory");
    }
    if (prot.ssh !== null && (cwd === prot.ssh || cwd.startsWith(`${prot.ssh}/`))) {
      reasons.add(writes ? "writes ~/.ssh" : "reads ~/.ssh");
    }
  }
  // A command with no named destination, run from inside an install root, writes there.
  if (cwd !== null && writesIntoCwd(verb, verbWords[0] ?? "", words)) {
    const within = (root: string | null) => root !== null && (cwd === root || cwd.startsWith(`${root}/`));
    if (within(prot.skillsDir)) reasons.add("writes an installed skill");
    else if (within(prot.agentDir)) reasons.add("writes rho's agent directory");
    if (within(prot.homeAgents)) reasons.add("writes ~/.agents, which pi loads skills from");
  }
  // A write reason already says more than a read reason for the same file.
  if ([...reasons].some((r) => r.startsWith("writes rho's config"))) {
    for (const r of [...reasons]) if (r.startsWith("reads rho's config (")) reasons.delete(r);
  }
  return [...reasons];
}

/** The directory a `cd`/`pushd` part moves to: null when it cannot be known. */
function cdTarget(canon: string, cwd: string | null, home: string): string | null | undefined {
  const words = shellWords(normalizeCommand(canon));
  const verb = posix.basename(words[0] ?? "");
  if (verb === "popd") return null;
  if (verb !== "cd" && verb !== "pushd") return undefined;
  const operand = words.slice(1).find((w) => !w.startsWith("-") || w === "-");
  if (operand === undefined) return home === "" ? null : home;
  if (operand === "-" || /[$`(]/.test(operand)) return null;
  return resolveWord(operand, cwd);
}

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

/** Analyze a shell command: its parts with reasons, and the hard limits it hits. */
export function analyzeCommand(command: string, env: ShellEnv): CommandAnalysis {
  const raw = scan(command);
  const texts = raw.map((p) => stripWrappers(p.text));
  const canons = raw.map((p) => canonical(p.text, env.home));
  const parts = raw.map((p, i) => ({
    text: texts[i] as string,
    reasons: partReasons(raw, texts, canons, i),
    substitution: /\$\(|`|[<>]\(/.test(p.text),
  }));
  const never = new Set<string>();
  const alwaysAsk = new Set<string>();
  const stops = KILL_RHO(env.rhoPid).map((re) => new RegExp(re));

  // Lexical hard limits run on the whole command (a fork bomb spans separators) and on every part, as written
  // and as the shell would see it.
  for (const text of [command, canonical(command, env.home), ...texts, ...canons]) {
    // /proc/<pid>/environ holds every variable rho was started with, provider keys included.
    if (PROC_ENVIRON.test(text)) alwaysAsk.add("reads a process environment");
    for (const r of neverReasons(text)) never.add(r);
    if (stops.some((re) => re.test(text))) alwaysAsk.add("stops or kills rho");
  }

  // Path-aware limits walk the commands in order, tracking the directory a `cd` has moved to.
  const dirs = [...new Set(env.protectedFiles.map((f) => posix.dirname(f)))];
  const prot: Protected = { files: env.protectedFiles, dirs, ssh: env.home === "" ? null : `${env.home}/.ssh`, skillsDir: env.skillsDir ?? null, mcpJson: env.mcpJson ?? null, agentDir: env.agentDir ?? null, homeAgents: env.homeAgents ?? null, agentExempt: env.agentExempt ?? [], home: env.home };
  let cwd: string | null = env.workspace !== undefined ? posix.resolve(env.workspace) : null;
  let chain = false; // an earlier part of this pipeline names `/`, home or an ancestor
  raw.forEach((p, i) => {
    const piped = /^\|&?$/.test(p.sep);
    const units = [...nestedParts(p.text).map((t) => ({ canon: canonical(t, env.home), top: false })), { canon: canons[i] as string, top: true }];
    for (const u of units) {
      for (const r of deletionReasons(u.canon, cwd, env.home, u.top && piped && chain)) never.add(r);
      for (const r of protectedReasons(u.canon, cwd, prot)) alwaysAsk.add(r);
      const moved = cdTarget(u.canon, cwd, env.home);
      if (moved !== undefined) cwd = moved;
      if (u.top) {
        const names = wordsOf(u.canon).slice(1).map(normalizeOperand);
        const roots = names.some((w) => isRootOrHome(w, cwd, env.home));
        chain = piped ? chain || roots : roots;
      }
    }
  });
  const inner = raw.flatMap((p) => nestedParts(p.text));
  const nested = [...inner, ...[...raw.map((p) => p.text), ...inner].flatMap((t) => flowCommands(t))].map(stripWrappers);
  return { never: [...never], alwaysAsk: [...alwaysAsk], parts, nested };
}
