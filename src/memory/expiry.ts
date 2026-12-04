/**
 * Expiry markers on memory lines: `(2026-12-03, until 2026-12-15) …` or `(until 2026-12-15) …`.
 * A line expires once its `until` day is behind today; the `until` day itself still counts as valid.
 */

const UNTIL = /\(\s*(?:\d{4}-\d{2}-\d{2}\s*,\s*)?until\s+(\d{4}-\d{2}-\d{2})\s*\)/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether `s` names a real calendar day written `YYYY-MM-DD`. */
function realDay(s: string): boolean {
  const m = DATE.exec(s);
  if (!m) return false;
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1) return false;
  return day <= new Date(Date.UTC(Number(m[1]), month, 0)).getUTCDate();
}

/** The `until` day on a memory line, or undefined when it carries none or an invalid one. */
export function expiryOf(line: string): string | undefined {
  const m = UNTIL.exec(line);
  return m && realDay(m[1]!) ? m[1] : undefined;
}

/** Whether the line's `until` day is before `today` (both `YYYY-MM-DD`). A malformed today expires nothing. */
export function isExpired(line: string, today: string): boolean {
  if (!realDay(today)) return false;
  const until = expiryOf(line);
  return until !== undefined && until < today;
}

/** Today in `timeZone`, as `YYYY-MM-DD`; the same zone the clock extension shows the owner. */
export function todayIn(timeZone: string, now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")!.value;
  const month = parts.find((p) => p.type === "month")!.value;
  const day = parts.find((p) => p.type === "day")!.value;
  return `${year}-${month}-${day}`;
}
