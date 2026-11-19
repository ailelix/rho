/**
 * Shell command analysis for approval: splits a command into parts, strips
 * wrappers, and flags dangerous patterns and hard limits. Pure; no I/O.
 */

/** What the analysis needs to know about the machine rho runs on. */
export interface ShellEnv {
  home: string;
  protectedFiles: readonly string[];
  rhoPid: number;
}

export interface CommandPart {
  /** The part with wrappers stripped and whitespace collapsed. */
  text: string;
  reasons: string[];
  /** True when the part contains `$(…)` or a backtick substitution. */
  substitution: boolean;
}

export interface CommandAnalysis {
  /** Hard limits: the command never runs. */
  never: string[];
  /** Hard limits: the owner is always asked. */
  alwaysAsk: string[];
  parts: CommandPart[];
}

interface RawPart {
  text: string;
  /** The separator in front of this part ("" for the first). */
  sep: string;
}

/** Scan a command into parts; never splits inside quotes, `$(…)`, backticks or after a backslash. */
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
      if (c === "(") depth++;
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
    } else if (c === "$" && command[i + 1] === "(") {
      depth = 1;
      cur += "$(";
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

const DISK = "(?:sd|hd|vd|xvd|nvme|mmcblk|disk|md|dm-|mapper/)";
const WHOLE_DISK = "(?:(?:sd|hd|vd|xvd)[a-z]+|nvme\\d+n\\d+|mmcblk\\d+|disk\\d+)(?!\\w)";
const ETC = "['\"]?/etc(?:/|(?=[\\s'\";|&]|$))";
const NOT_SEP = "[^|;&\\n]";
const INTERPRETERS = "(?:sh|bash|zsh|dash|python3?|perl|ruby|node)";

const PART_PATTERNS: [string, RegExp][] = [
  ["recursive deletion", /\brm\s+(?:\S+\s+)*?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)(?=\s|$|['")])/],
  ["find -delete", new RegExp(`\\bfind\\b${NOT_SEP}*\\s-delete\\b`)],
  ["find -exec rm", new RegExp(`\\bfind\\b${NOT_SEP}*-exec\\s+rm\\b`)],
  ["xargs rm", new RegExp(`\\bxargs\\b${NOT_SEP}*?\\srm\\b`)],
  ["chmod 777", new RegExp(`\\bchmod\\b${NOT_SEP}*\\s(?:0?777|(?:a|ugo)\\+rwx)\\b`)],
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
  ["disk wipe", /\b(?:shred|wipefs)\b/],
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

function partReasons(parts: RawPart[], texts: string[], i: number): string[] {
  const text = texts[i] as string;
  const reasons = PART_PATTERNS.filter(([, re]) => re.test(text)).map(([reason]) => reason);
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

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** An rm operand without quotes, a leading `(`, or a trailing `)`, backtick or `;` left by a substitution or subshell. */
const normalizeOperand = (token: string): string =>
  token.replace(/["']/g, "").replace(/^\(+/, "").replace(/[)`;]+$/, "");

/** Whether a recursive `rm` in `text` targets `/`, the home directory, or uses --no-preserve-root. */
function removesRootOrHome(text: string, home: string): boolean {
  const homes = new Set(["~", "$HOME", "${HOME}", home]);
  for (const m of text.matchAll(/\brm\b([^|;&\n]*)/g)) {
    const tokens = (m[1] as string).split(/\s+/).filter(Boolean);
    if (tokens.includes("--no-preserve-root")) return true;
    const recursive = tokens.some((t) => /^-[a-zA-Z]*[rR]/.test(t) || t === "--recursive");
    if (!recursive) continue;
    for (const token of tokens) {
      if (token.startsWith("-") && token !== "-") continue;
      const operand = normalizeOperand(token);
      const base = operand.replace(/\/\*?$/, "");
      if ((operand.startsWith("/") && base === "") || homes.has(base)) return true;
    }
  }
  return false;
}

const FORK_BOMB = /([^\s(){}|&;]+)\s*\(\)\s*\{\s*\1\s*\|\s*\1\s*&\s*\}\s*;\s*\1/;

function neverReasons(text: string, home: string): string[] {
  const reasons: string[] = [];
  if (removesRootOrHome(text, home)) reasons.push("rm -rf on / or ~");
  if (FORK_BOMB.test(text)) reasons.push("fork bomb");
  if (
    new RegExp(`\\bmkfs\\S*${NOT_SEP}*\\s['"]?/dev/`).test(text) ||
    new RegExp(`\\bdd\\b${NOT_SEP}*\\sof=['"]?/dev/${WHOLE_DISK}`).test(text) ||
    new RegExp(`>>?\\s*['"]?/dev/${WHOLE_DISK}`).test(text)
  ) {
    reasons.push("mkfs or dd on a disk");
  }
  return reasons;
}

/** Whether `text` writes to a path matching the regex source `target`. */
function writesTo(text: string, target: string): boolean {
  const t = `${target}(?![\\w.-])`;
  return [
    `>>?\\s*["']?${t}`,
    `\\b(?:tee|cp|mv|rm|truncate|ln|install|chmod|chown)\\b${NOT_SEP}*?[\\s"']${t}`,
    `\\b(?:sed|perl)\\b${NOT_SEP}*?\\s-[a-zA-Z]*i\\S*${NOT_SEP}*?[\\s"']${t}`,
  ].some((re) => new RegExp(re).test(text));
}

/** Whether `text` reads from a path matching `target`: a plain argument, or a redirection into stdin. */
function readsFrom(text: string, target: string): boolean {
  const t = `${target}(?![\\w.-])`;
  return [
    // Any command taking the file as an argument: `cat x`, `less x`, `grep . x`, `head -n1 x`.
    `(?:^|[|;&])\\s*(?:\\S+\\s+)*?["']?${t}`,
    `(?:^|[|;&])\\s*\\S+(?:\\s+-\\S+)*\\s+["']?${t}`,
    `<\\s*["']?${t}`,
  ].some((re) => new RegExp(re).test(text));
}

function alwaysAskReasons(text: string, env: ShellEnv): string[] {
  const reasons: string[] = [];
  for (const file of env.protectedFiles) {
    const forms = [escapeRe(file)];
    if (file.startsWith(`${env.home}/`)) forms.push(escapeRe(`~${file.slice(env.home.length)}`));
    if (writesTo(text, `(?:${forms.join("|")})`)) {
      reasons.push(`writes rho's config (${file.split("/").pop()})`);
    }
  }
  const ssh = `(?:~|\\$HOME|\\$\\{HOME\\}|${escapeRe(env.home)})/\\.ssh`;
  if (writesTo(text, ssh)) reasons.push("writes ~/.ssh");
  const stops = [
    `\\b(?:pkill|killall)\\b${NOT_SEP}*\\brho\\b`,
    `\\bkill\\b${NOT_SEP}*\\s${env.rhoPid}(?!\\w)`,
    `\\bkill\\b${NOT_SEP}*?(?:\\$\\(|\`)[^)\`]*\\brho\\b`,
    `\\bkill\\b${NOT_SEP}*\\s-1(?=\\s|$|['"])`,
    `\\bsystemctl\\b${NOT_SEP}*\\b(?:stop|kill|restart)\\b${NOT_SEP}*\\brho\\b`,
  ];
  if (stops.some((re) => new RegExp(re).test(text))) reasons.push("stops or kills rho");
  // Reading rho's config or .env is the same exposure as writing it: every secret in the file, in a tool
  // result. A command that only redirects into the file is a write, and the write reason already says so.
  const already = reasons.some((r) => r.startsWith("writes rho's config"));
  if (!already) {
    for (const file of env.protectedFiles) {
      const forms = [escapeRe(file)];
      if (file.startsWith(`${env.home}/`)) forms.push(escapeRe(`~${file.slice(env.home.length)}`));
      if (readsFrom(text, `(?:${forms.join("|")})`)) {
        reasons.push(`reads rho's config (${file.split("/").pop()})`);
        break;
      }
    }
  }
  return reasons;
}

/** Analyze a shell command: its parts with reasons, and the hard limits it hits. */
export function analyzeCommand(command: string, env: ShellEnv): CommandAnalysis {
  const raw = scan(command);
  const texts = raw.map((p) => stripWrappers(p.text));
  const parts = raw.map((p, i) => ({
    text: texts[i] as string,
    reasons: partReasons(raw, texts, i),
    substitution: /\$\(|`/.test(p.text),
  }));
  const never = new Set<string>();
  const alwaysAsk = new Set<string>();
  // Hard limits also run on the whole command: a fork bomb spans separators.
  for (const text of [command, ...texts]) {
    for (const r of neverReasons(text, env.home)) never.add(r);
    for (const r of alwaysAskReasons(text, env)) alwaysAsk.add(r);
  }
  return { never: [...never], alwaysAsk: [...alwaysAsk], parts };
}
