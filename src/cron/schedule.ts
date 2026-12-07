/**
 * Cron schedules: a one-off instant or a five-field cron expression, resolved in a named time zone.
 * All local-time arithmetic goes through `Intl.DateTimeFormat`, so DST gaps and repeats behave the way the
 * zone says rather than the way an offset guess would.
 */
import { ConfigError } from "../config/load.ts";

export type Schedule = { kind: "once"; at: Date } | { kind: "cron"; expr: string } | { kind: "webhook" };

/** The parts of the parsed expression: each is the set of values it matches. */
export interface CronFields { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domStar: boolean; dowStar: boolean }

const NAMES = ["minute", "hour", "day of month", "month", "day of week"] as const;
const RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

/** The wall time of an instant in a zone, as the zone's own clock would show it. */
function wallTime(date: Date, timeZone: string): { y: number; mo: number; d: number; h: number; mi: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(date);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute") };
}

/** The zone's offset from UTC at an instant, in minutes. */
function offsetMinutes(date: Date, timeZone: string): number {
  // Compare the zone's wall clock (read as if it were UTC) with the instant itself.
  const w = wallTime(date, timeZone);
  const asUtc = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  return Math.round((asUtc - date.getTime()) / 60_000);
}

/**
 * The instant at which the zone's clock reads this wall time, or undefined when no instant does
 * (a wall time inside a spring-forward gap). Where a wall time happens twice, one instant is returned, so a
 * repeated hour fires the entry once for that wall time rather than twice.
 */
function instantOf(w: { y: number; mo: number; d: number; h: number; mi: number }, timeZone: string): Date | undefined {
  const target = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  const sameWall = (d: Date) => {
    const b = wallTime(d, timeZone);
    return b.y === w.y && b.mo === w.mo && b.d === w.d && b.h === w.h && b.mi === w.mi;
  };
  // Start one day earlier so on a fall-back repeat we land on the first occurrence, then iterate offsets until stable.
  let probe = new Date(target - 86_400_000);
  const seen = new Set<number>();
  for (let i = 0; i < 6; i++) {
    const off = offsetMinutes(probe, timeZone);
    const candidate = new Date(target - off * 60_000);
    if (sameWall(candidate)) return candidate;
    if (seen.has(candidate.getTime())) return undefined;
    seen.add(candidate.getTime());
    probe = candidate;
  }
  return undefined;
}

function parseField(text: string, i: number, allowStarName: boolean): { values: Set<number>; star: boolean } {
  const [lo, hi] = RANGES[i]!;
  const name = NAMES[i]!;
  const out = new Set<number>();
  const star = text === "*";
  if (allowStarName && text === "*") return { values: out, star };
  for (const part of text.split(",")) {
    const m = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!m) throw new ConfigError(`cron: "${part}" is not valid in the ${name} field`);
    const step = m[3] === undefined ? 1 : Number(m[3]);
    if (step < 1) throw new ConfigError(`cron: the ${name} step must be at least 1`);
    const from = m[1] === "*" ? lo : Number(m[1]);
    const to = m[2] !== undefined ? Number(m[2]) : m[1] === "*" ? hi : from;
    if (from < lo || from > hi) throw new ConfigError(`cron: ${from} is out of range for the ${name} field (${lo}-${hi})`);
    if (to < lo || to > hi) throw new ConfigError(`cron: ${to} is out of range for the ${name} field (${lo}-${hi})`);
    if (to < from) throw new ConfigError(`cron: the ${name} range ${from}-${to} runs backwards`);
    for (let v = from; v <= to; v += step) out.add(v);
  }
  return { values: out, star };
}

/** Parse and check a five-field expression; throws ConfigError naming the field. */
export function parseCron(text: string): string {
  const fields = text.trim().split(/\s+/);
  if (fields.length !== 5) throw new ConfigError(`cron: expected five fields (minute hour day-of-month month day-of-week), got ${fields.length}`);
  fields.forEach((f, i) => parseField(f, i, i === 2 || i === 4));
  return fields.join(" ");
}

function fieldsOf(expr: string): CronFields {
  const parts = parseCron(expr).split(" ");
  const [minute, hour, dom, month, dow] = parts.map((f, i) => parseField(f, i, i === 2 || i === 4));
  return {
    minute: minute!.values, hour: hour!.values, dom: dom!.values, month: month!.values, dow: dow!.values,
    domStar: dom!.star, dowStar: dow!.star,
  };
}

/** Day-of-month and day-of-week are an OR when both are restricted, as in Vixie cron. */
function dayMatches(f: CronFields, d: Date): boolean {
  if (!f.month.has(d.getUTCMonth() + 1)) return false;
  const dom = f.dom.has(d.getUTCDate());
  const dow = f.dow.has(d.getUTCDay());
  if (f.domStar && f.dowStar) return true;
  if (f.domStar) return dow;
  if (f.dowStar) return dom;
  return dom || dow;
}

/** `"2026-11-20 09:00"` in the zone, or an ISO instant carrying Z or an offset. */
export function parseOnce(text: string, timeZone: string, now: Date): Date {
  const t = text.trim();
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(t)) {
    const d = new Date(t);
    if (Number.isNaN(d.getTime())) throw new ConfigError(`cron: "${text}" is not a time I understand`);
    return d;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(t);
  if (!m) throw new ConfigError(`cron: "${text}" is not a time I understand (use "YYYY-MM-DD HH:MM" or an ISO instant)`);
  const wall = { y: Number(m[1]), mo: Number(m[2]), d: Number(m[3]), h: Number(m[4]), mi: Number(m[5]) };
  const at = instantOf(wall, timeZone);
  if (!at) throw new ConfigError(`cron: ${text} does not exist in ${timeZone} (a daylight-saving gap)`);
  if (Number.isNaN(at.getTime())) throw new ConfigError(`cron: "${text}" is not a time I understand`);
  void now;
  return at;
}

const MAX_STEPS = 5 * 366 * 24 * 60;   // five years of minutes: past that, the entry can never fire

/** The first time strictly after `after` that the schedule matches, in `timeZone`. */
export function nextOccurrence(s: Schedule, timeZone: string, after: Date): Date | undefined {
  if (s.kind === "webhook") return undefined;
  // A one-off keeps its own time whether or not it has passed, so a missed one still fires at startup.
  if (s.kind === "once") return s.at;
  const f = fieldsOf(s.expr);
  // Walk minute by minute in the zone's wall clock; DST is handled by converting each candidate back.
  const start = wallTime(after, timeZone);
  const cursor = new Date(Date.UTC(start.y, start.mo - 1, start.d, start.h, start.mi));
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  for (let i = 0; i < MAX_STEPS; i++) {
    const w = { y: cursor.getUTCFullYear(), mo: cursor.getUTCMonth() + 1, d: cursor.getUTCDate(), h: cursor.getUTCHours(), mi: cursor.getUTCMinutes() };
    if (f.minute.has(w.mi) && f.hour.has(w.h) && dayMatches(f, cursor)) {
      const at = instantOf(w, timeZone);
      // A wall time inside a DST gap does not exist; the walk simply continues to the next real minute.
      if (at && at.getTime() >= after.getTime()) return at;
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + 1);
  }
  return undefined;
}

/** Whether the entry's next time has arrived. */
export function isDue(next: Date, now: Date): boolean {
  return next.getTime() <= now.getTime();
}

/** The entry's next time after `now`; a one-off keeps its own time so a missed one still fires. */
export function nextAfter(s: Schedule, timeZone: string, now: Date): Date | undefined {
  if (s.kind === "webhook") return undefined;
  if (s.kind === "once") return s.at;
  return nextOccurrence(s, timeZone, now);
}
