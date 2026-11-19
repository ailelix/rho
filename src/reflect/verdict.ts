/**
 * The reviewer's answer: one of four words, optionally followed by a note. Parsing is strict and total — an
 * answer rho does not understand is OK, because a rambling reviewer must never change what the owner is told.
 */

export type Verdict =
  | { kind: "ok" }
  | { kind: "aside"; note: string }
  | { kind: "concern"; note: string }
  | { kind: "blocker"; note: string };

const NOTE_MAX = 400;

/** The first word decides; anything it does not recognise is OK. */
export function parseVerdict(text: string): Verdict {
  const t = text.replace(/^[\s*`#>-]+/, "").trim();
  const m = /^([A-Za-z]+)\b/.exec(t);
  const word = m?.[1]?.toUpperCase();
  const rest = m ? t.slice(m[0].length) : "";
  const note = rest.replace(/^[\s:—–-]+/, "").trim().slice(0, NOTE_MAX);
  switch (word) {
    case "ASIDE":
      return note ? { kind: "aside", note } : { kind: "ok" };
    case "CONCERN":
      return note ? { kind: "concern", note } : { kind: "ok" };
    case "BLOCKER":
      return note ? { kind: "blocker", note } : { kind: "ok" };
    default:
      return { kind: "ok" };
  }
}

/** An aside rides along with the reply as a short italic note. */
export function asideLine(v: Verdict): string | undefined {
  return v.kind === "aside" ? `_${v.note}_` : undefined;
}
