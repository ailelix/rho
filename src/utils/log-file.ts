import { appendFileSync, constants, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { lstat, open, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import type { Level } from "../log.ts";

export const LOG_FILENAME = "rho.log";
const LOG_ROTATED_RE = /^rho\.log\.([1-9]\d*)$/;
const LOG_LINE_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z) (DEBUG|INFO|WARN|ERROR)(?: \[([^\]]*)\])? (.*)$/;
const LEVEL_ORDER: Record<Level, number> = { debug: 0, info: 1, warn: 2, error: 3 };
const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface RotatingFileSinkOptions {
  dir: string;
  filename?: string;
  maxBytes: number;
  keep: number;
  /** Optional terminal tee; returns true if the line was written to stdout/stderr. */
  tee?: (level: Level, line: string) => boolean;
  /** Fallback stderr writer used on file write failure (default: process.stderr.write). */
  stderr?: (chunk: string) => void;
}

/**
 * Synchronous size-rotating log file sink.
 * Appends synchronously so crash-time lines reach disk; never throws on I/O errors (falls back to stderr once).
 */
function sizeOf(path: string): number {
  try {
    return statSync(path).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return 0;
  }
}

export class RotatingFileSink {
  private readonly dir: string;
  private readonly filename: string;
  private readonly filePath: string;
  private readonly maxBytes: number;
  private readonly keep: number;
  private readonly tee: ((level: Level, line: string) => boolean) | undefined;
  private readonly stderr: (chunk: string) => void;
  private failed = false;
  /** The file's size as this sink has written it; read from disk once, on the first write. */
  private size: number | undefined;

  constructor(o: RotatingFileSinkOptions) {
    this.dir = o.dir;
    this.filename = o.filename ?? LOG_FILENAME;
    this.filePath = join(this.dir, this.filename);
    this.maxBytes = Math.max(1, o.maxBytes);
    this.keep = Math.max(0, o.keep);
    this.tee = o.tee;
    this.stderr = o.stderr ?? ((s) => { process.stderr.write(s); });
  }

  readonly write = (level: Level, line: string): void => {
    const wroteTerminal = this.tee ? this.tee(level, line) : false;
    if (this.failed) {
      if (!wroteTerminal) this.stderr(`${line}\n`);
      return;
    }
    const payload = `${line}\n`;
    const bytes = Buffer.byteLength(payload, "utf8");
    try {
      if (this.size === undefined) {
        mkdirSync(this.dir, { recursive: true });
        this.size = sizeOf(this.filePath);
      }
      if (this.size > 0 && this.size + bytes > this.maxBytes) {
        // Re-stat before rotating in case a concurrent process (e.g. tui vs serve) already rotated.
        const diskSize = sizeOf(this.filePath);
        if (diskSize > 0 && diskSize + bytes > this.maxBytes) {
          this.rotate();
          this.size = 0;
        } else {
          this.size = diskSize;
        }
      }
      try {
        appendFileSync(this.filePath, payload, "utf8");
      } catch (e) {
        // The directory went away under us (someone cleared the logs): make it again, once, and start counting afresh.
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        mkdirSync(this.dir, { recursive: true });
        appendFileSync(this.filePath, payload, "utf8");
        this.size = 0;
      }
      this.size += bytes;
    } catch (e) {
      this.failed = true;
      try {
        this.stderr(`${new Date().toISOString()} WARN [log] log file write failed (${errMsg(e)}); falling back to stderr\n`);
        if (!wroteTerminal) this.stderr(payload);
      } catch { /* nothing else we can do */ }
    }
  };

  private renameIgnoreEnoent(src: string, dst: string): void {
    try {
      renameSync(src, dst);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }

  private rotate(): void {
    if (this.keep <= 0) {
      rmSync(this.filePath, { force: true });
      return;
    }
    rmSync(`${this.filePath}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      this.renameIgnoreEnoent(`${this.filePath}.${i}`, `${this.filePath}.${i + 1}`);
    }
    this.renameIgnoreEnoent(this.filePath, `${this.filePath}.1`);
  }
}

/** Creates a terminal tee for `rho serve`: writes to stdout/stderr only when the respective stream is a TTY. */
export function terminalTee(o: {
  stdoutIsTty?: boolean;
  stderrIsTty?: boolean;
  writeStdout?: (s: string) => void;
  writeStderr?: (s: string) => void;
} = {}): (level: Level, line: string) => boolean {
  const stdoutIsTty = o.stdoutIsTty ?? (process.stdout.isTTY === true);
  const stderrIsTty = o.stderrIsTty ?? (process.stderr.isTTY === true);
  const writeStdout = o.writeStdout ?? ((s) => { process.stdout.write(s); });
  const writeStderr = o.writeStderr ?? ((s) => { process.stderr.write(s); });
  return (level, line) => {
    const isErr = level === "warn" || level === "error";
    if (isErr) {
      if (!stderrIsTty) return false;
      writeStderr(`${line}\n`);
      return true;
    }
    if (!stdoutIsTty) return false;
    writeStdout(`${line}\n`);
    return true;
  };
}

export function isValidLogFilename(name: string): boolean {
  return name === LOG_FILENAME || LOG_ROTATED_RE.test(name);
}

export interface LogFileInfo {
  name: string;
  size: number;
  mtimeMs: number;
}

export async function listLogFiles(dir: string): Promise<LogFileInfo[]> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const valid = names.filter(isValidLogFilename);
  valid.sort((a, b) => {
    if (a === LOG_FILENAME) return -1;
    if (b === LOG_FILENAME) return 1;
    const na = Number(LOG_ROTATED_RE.exec(a)?.[1] ?? 0);
    const nb = Number(LOG_ROTATED_RE.exec(b)?.[1] ?? 0);
    return na - nb;
  });
  const out: LogFileInfo[] = [];
  for (const name of valid) {
    try {
      const st = await lstat(join(dir, name));
      if (!st.isSymbolicLink() && st.isFile()) out.push({ name, size: st.size, mtimeMs: st.mtimeMs });
    } catch { /* vanished between readdir and lstat */ }
  }
  return out;
}

export function listLogFilesSync(dir: string): string[] {
  try {
    return readdirSync(dir).filter(isValidLogFilename);
  } catch {
    return [];
  }
}

export interface ParsedLogLine {
  raw: string;
  ts?: string;
  level?: Level;
  ctx?: string;
  msg: string;
}

export function parseLogLine(raw: string): ParsedLogLine {
  const m = LOG_LINE_RE.exec(raw);
  if (!m) return { raw, msg: raw };
  return {
    raw,
    ts: m[1]!,
    level: m[2]!.toLowerCase() as Level,
    ...(m[3] !== undefined ? { ctx: m[3] } : {}),
    msg: m[4]!,
  };
}

export interface LogSliceOptions {
  file?: string;
  level?: Level;
  q?: string;
  before?: number;
  after?: number;
  limit?: number;
}

export interface LogSliceResult {
  files: LogFileInfo[];
  file: string;
  size: number;
  startOffset: number;
  endOffset: number;
  hasMore: boolean;
  rotated?: boolean;
  lines: ParsedLogLine[];
}

const DEFAULT_LIMIT = 200;
const MAX_LIMIT = 1000;
const INITIAL_CHUNK_BYTES = 64 * 1024;
const MAX_SCAN_BYTES = 2 * 1024 * 1024;

interface OffsetLine {
  offset: number;
  endOffset: number;
  parsed: ParsedLogLine;
  effectiveLevel: Level;
}

function splitChunkLines(buf: Buffer, baseOffset: number, skipFirstPartial: boolean): { items: OffsetLine[]; consumedEnd: number } {
  const items: OffsetLine[] = [];
  let pos = 0;
  if (skipFirstPartial) {
    const firstNl = buf.indexOf(0x0a);
    if (firstNl < 0) return { items: [], consumedEnd: baseOffset };
    pos = firstNl + 1;
  }
  let lastLevel: Level = "info";
  let consumedEnd = baseOffset + pos;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const lineEnd = nl >= 0 ? nl : buf.length;
    const isComplete = nl >= 0;
    const rawEnd = lineEnd > pos && buf[lineEnd - 1] === 0x0d ? lineEnd - 1 : lineEnd;
    const raw = buf.subarray(pos, rawEnd).toString("utf8");
    const nextPos = isComplete ? nl + 1 : buf.length;
    if (raw.length > 0) {
      const parsed = parseLogLine(raw);
      if (parsed.level) lastLevel = parsed.level;
      items.push({
        offset: baseOffset + pos,
        endOffset: baseOffset + nextPos,
        parsed,
        effectiveLevel: parsed.level ?? lastLevel,
      });
    }
    consumedEnd = baseOffset + nextPos;
    pos = nextPos;
  }
  return { items, consumedEnd };
}

function matchesFilter(item: OffsetLine, minLevel: Level | undefined, qLower: string | undefined): boolean {
  if (minLevel && LEVEL_ORDER[item.effectiveLevel] < LEVEL_ORDER[minLevel]) return false;
  if (qLower && !item.parsed.raw.toLowerCase().includes(qLower)) return false;
  return true;
}

/**
 * Reads a filtered slice of a log file (tail, earlier page before an offset, or follow after an offset).
 */
export async function readLogSlice(dir: string, opts: LogSliceOptions = {}): Promise<LogSliceResult> {
  const files = await listLogFiles(dir);
  const file = opts.file && isValidLogFilename(opts.file) ? opts.file : LOG_FILENAME;
  const limit = Math.max(1, Math.min(MAX_LIMIT, opts.limit ?? DEFAULT_LIMIT));
  const minLevel = opts.level;
  const qLower = opts.q?.trim() ? opts.q.trim().toLowerCase() : undefined;

  const filePath = join(dir, file);
  let fh: FileHandle | undefined;
  try {
    const lst = await lstat(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { files, file, size: 0, startOffset: 0, endOffset: 0, hasMore: false, lines: [] };
    }
    fh = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = await fh.stat();
    if (!st.isFile()) {
      return { files, file, size: 0, startOffset: 0, endOffset: 0, hasMore: false, lines: [] };
    }
    const size = st.size;

    // Follow mode: read new bytes appended after `opts.after`.
    if (opts.after !== undefined) {
      if (opts.after > size) {
        // File was rotated or truncated; return fresh tail with rotated=true.
        const fresh = await readBackward(fh, size, size, limit, minLevel, qLower);
        return { files, file, size, ...fresh, rotated: true };
      }
      if (opts.after === size) {
        return { files, file, size, startOffset: size, endOffset: size, hasMore: size > 0, lines: [] };
      }
      const toRead = Math.min(size - opts.after, MAX_SCAN_BYTES);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, opts.after);
      const slice = buf.subarray(0, bytesRead);
      // Only consume up to the last newline so a half-written line is picked up on the next poll.
      const lastNl = slice.lastIndexOf(0x0a);
      if (lastNl < 0) {
        return { files, file, size, startOffset: opts.after, endOffset: opts.after, hasMore: opts.after > 0, lines: [] };
      }
      const complete = slice.subarray(0, lastNl + 1);
      const { items, consumedEnd } = splitChunkLines(complete, opts.after, false);
      const matched = items.filter((it) => matchesFilter(it, minLevel, qLower)).slice(-limit);
      return {
        files,
        file,
        size,
        startOffset: matched[0]?.offset ?? opts.after,
        endOffset: consumedEnd,
        hasMore: opts.after > 0,
        lines: matched.map((it) => it.parsed),
      };
    }

    // Tail or "load earlier" mode.
    const endCursor = opts.before !== undefined ? Math.max(0, Math.min(size, opts.before)) : size;
    const res = await readBackward(fh, size, endCursor, limit, minLevel, qLower);
    return { files, file, size, ...res };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP") {
      return { files, file, size: 0, startOffset: 0, endOffset: 0, hasMore: false, lines: [] };
    }
    throw e;
  } finally {
    if (fh !== undefined) await fh.close().catch(() => {});
  }
}

async function readBackward(
  fh: FileHandle,
  _size: number,
  endCursor: number,
  limit: number,
  minLevel: Level | undefined,
  qLower: string | undefined,
): Promise<{ startOffset: number; endOffset: number; hasMore: boolean; lines: ParsedLogLine[] }> {
  if (endCursor <= 0) {
    return { startOffset: 0, endOffset: 0, hasMore: false, lines: [] };
  }
  let scanBytes = INITIAL_CHUNK_BYTES;
  for (;;) {
    const start = Math.max(0, endCursor - scanBytes);
    const len = endCursor - start;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, start);
    const slice = buf.subarray(0, bytesRead);
    const { items } = splitChunkLines(slice, start, start > 0);
    const matched = items.filter((it) => matchesFilter(it, minLevel, qLower));
    if (matched.length >= limit || start === 0 || scanBytes >= MAX_SCAN_BYTES) {
      const taken = matched.slice(-limit);
      const startOffset =
        taken.length >= limit && taken.length < matched.length
          ? taken[0]!.offset
          : taken.length === limit && items.length > 0 && taken[0]!.offset > items[0]!.offset
            ? taken[0]!.offset
            : start > 0
              ? (items[0]?.offset ?? start)
              : 0;
      return {
        startOffset,
        endOffset: endCursor,
        hasMore: startOffset > 0,
        lines: taken.map((it) => it.parsed),
      };
    }
    scanBytes = Math.min(MAX_SCAN_BYTES, scanBytes * 2);
  }
}
