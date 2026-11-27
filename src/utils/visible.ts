/**
 * Makes control characters visible: a call, a reply or a session title is model-written text and must not carry
 * terminal escapes (an SGR "conceal" would hide part of a command from the prompt) or tabs that shift a border.
 * `\n` survives only when `keepNewline`. Shared by the TUI's screen and by text rho builds for any platform
 * (an install prompt), so it imports nothing.
 */
export function visible(s: string, keepNewline = false): string {
  let out = "";
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (ch === "\n") out += keepNewline ? "\n" : "↵";
    else if (ch === "\t") out += "    ";
    else if (c < 0x20) out += String.fromCodePoint(0x2400 + c);
    else if (c === 0x7f) out += "␡";
    // The C1 controls, the line and paragraph separators and the bidi controls draw nothing (or reorder what
    // follows): each shows as one replacement character, so none is dropped silently.
    else if ((c >= 0x80 && c <= 0x9f) || c === 0x2028 || c === 0x2029 || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069)) out += "\uFFFD";
    else out += ch;
  }
  return out;
}

/**
 * Whether a name holds a character that could break or forge a line where it is shown: the C0 and C1 controls,
 * DEL, the Unicode line and paragraph separators, and the bidirectional overrides that reorder what is drawn.
 */
export function hasControl(s: string): boolean {
  return /[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(s);
}

/** 950, 1k, 12.3k, 200k, 1M, 1.5M: one decimal at most, `.0` dropped. */
export function compactCount(n: number): string {
  const one = (v: number, unit: string) => `${String(Math.round(v * 10) / 10)}${unit}`;
  if (n < 1000) return String(n);
  const k = Math.round(n / 100) / 10;
  // 999.95k rounds to 1000k, which reads better as 1M.
  if (k < 1000) return one(n / 1000, "k");
  return one(n / 1_000_000, "M");
}
