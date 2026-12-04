/**
 * Undo records: the bytes a file held before one `write` or `edit`, so the owner can put it back after the
 * fact. One directory per record under `<data_dir>/undo/<id>/` holds `meta.json` and `before.bin`; no database
 * table, because records expire as whole units and are read only by `/undo`.
 *
 * A record is taken after approval and before the tool runs, and its `afterHash` is filled from the tool's
 * result. The hash is what lets `/undo` refuse when the file changed in between. Everything here fails closed:
 * when a snapshot cannot be taken or checked, the caller keeps the risk reason or refuses the revert.
 */
import { createHash, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

export const UNDO_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const UNDO_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const UNDO_MAX_BYTES = 200 * 1024 * 1024;

/** What one record says. `before.bin` carries the old bytes; `hasBefore` false means the file did not exist. */
export interface UndoRecord {
  id: string;
  at: number;
  sessionId?: string;
  runId?: string;
  /** The file's path, resolved through symlinks by the store's `resolvePath`. */
  path: string;
  hasBefore: boolean;
  /** sha256 of the file after the write; absent when the tool failed or never finished. */
  afterHash?: string;
}

export interface UndoSummary extends UndoRecord {
  /** Bytes the record holds back (0 for a file that did not exist). */
  bytes: number;
}

export type RevertResult = { ok: true; path: string; deleted: boolean } | { ok: false; why: string };

export interface UndoStoreOptions {
  /** Resolves a path through symlinks before it is recorded or reverted; identity when absent. */
  resolvePath?(path: string): string;
  now?(): number;
  maxFileBytes?: number;
  retentionMs?: number;
  maxBytes?: number;
}

interface Entry {
  meta: UndoRecord;
  bytes: number;
}

const HASH_CHUNK = 64 * 1024;

/** sha256 of a whole file, read in chunks so a file that grew past the snapshot limit is never fully allocated. */
export function sha256File(path: string): string {
  const h = createHash("sha256");
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(HASH_CHUNK);
    for (;;) {
      const n = readSync(fd, buf, 0, HASH_CHUNK, null);
      if (n <= 0) break;
      h.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return h.digest("hex");
}

export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const errCode = (e: unknown): string | undefined => {
  if (typeof e !== "object" || e === null || !("code" in e)) return undefined;
  return String(e.code);
};

export class UndoStore {
  private readonly entries = new Map<string, Entry>();
  private total = 0;
  private readonly resolvePath: (path: string) => string;
  private readonly now: () => number;
  private readonly maxFileBytes: number;
  private readonly retentionMs: number;
  private readonly maxBytes: number;

  constructor(private readonly root: string, o: UndoStoreOptions = {}) {
    this.resolvePath = o.resolvePath ?? ((p) => p);
    this.now = o.now ?? (() => Date.now());
    this.maxFileBytes = o.maxFileBytes ?? UNDO_MAX_FILE_BYTES;
    this.retentionMs = o.retentionMs ?? UNDO_RETENTION_MS;
    this.maxBytes = o.maxBytes ?? UNDO_MAX_BYTES;
    this.scan();
    this.prune();
  }

  /** Whether a snapshot of `path` can be taken: it does not exist, or it is a regular file within the limit. */
  canSnapshot(path: string): boolean {
    try {
      const st = statSync(this.resolvePath(path));
      return st.isFile() && st.size <= this.maxFileBytes;
    } catch (e) {
      return errCode(e) === "ENOENT";
    }
  }

  /** Snapshots `path`; undefined when it cannot be recorded (too large, not a file, unreadable). */
  take(o: { path: string; sessionId?: string; runId?: string }): string | undefined {
    const path = this.resolvePath(o.path);
    let before: Buffer | undefined;
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size > this.maxFileBytes) return undefined;
      before = readFileSync(path);
    } catch (e) {
      if (errCode(e) !== "ENOENT") return undefined;
    }
    const id = randomUUID().replaceAll("-", "").slice(0, 16);
    const dir = join(this.root, id);
    const meta: UndoRecord = {
      id,
      at: this.now(),
      ...(o.sessionId ? { sessionId: o.sessionId } : {}),
      ...(o.runId ? { runId: o.runId } : {}),
      path,
      hasBefore: before !== undefined,
    };
    try {
      mkdirSync(dir, { recursive: true });
      if (before !== undefined) writeFileSync(join(dir, "before.bin"), before);
      writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
    } catch {
      rmSync(dir, { recursive: true, force: true });
      return undefined;
    }
    const bytes = before?.length ?? 0;
    this.entries.set(id, { meta, bytes });
    this.total += bytes;
    this.prune();
    return id;
  }

  /** A finished tool call fills the after-hash; a failed one drops the record, since there is nothing to undo. */
  complete(id: string, succeeded: boolean): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (!succeeded) {
      this.remove(id);
      return;
    }
    try {
      const meta = { ...entry.meta, afterHash: sha256File(entry.meta.path) };
      writeFileSync(this.metaPath(id), JSON.stringify(meta));
      entry.meta = meta;
    } catch {
      this.remove(id);
    }
  }

  /** Records newest first. */
  list(): UndoSummary[] {
    return [...this.entries.values()]
      .map((e) => ({ ...e.meta, bytes: e.bytes }))
      .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
  }

  /** The newest record, or the newest one of `sessionId`. */
  latest(sessionId?: string): UndoSummary | undefined {
    return this.list().find((r) => sessionId === undefined || r.sessionId === sessionId);
  }

  /** The one record whose id starts with `prefix`; an error when none or several match. */
  find(prefix: string): { record: UndoSummary } | { error: string } {
    const hits = this.list().filter((r) => r.id.startsWith(prefix));
    if (hits.length === 1) return { record: hits[0]! };
    if (hits.length === 0) return { error: `No undo record ${prefix}.` };
    return { error: `${prefix} matches several undo records: ${hits.map((r) => r.id.slice(0, 4)).join(", ")}.` };
  }

  /** Whether `revert(id)` would succeed without `force` (the current bytes are still the write's own). */
  canRevert(id: string): { ok: true } | { ok: false; why: string } {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, why: "that undo record no longer exists" };
    const { meta } = entry;
    if (meta.afterHash === undefined) return { ok: false, why: "the write never finished, so its result cannot be checked" };
    let current: string | undefined;
    try {
      current = sha256File(meta.path);
    } catch (e) {
      if (errCode(e) !== "ENOENT") return { ok: false, why: `cannot read ${meta.path}` };
    }
    if (current === undefined) return { ok: false, why: `${meta.path} is gone since that write` };
    if (current !== meta.afterHash) return { ok: false, why: `${meta.path} changed since that write` };
    return { ok: true };
  }

  /**
   * Restores the file the record names, or deletes it when the write created it. Without `force` the current
   * bytes must be the ones the write left, so a later edit is never silently overwritten.
   */
  revert(id: string, force = false): RevertResult {
    const entry = this.entries.get(id);
    if (!entry) return { ok: false, why: "that undo record no longer exists" };
    const { meta } = entry;
    let current: string | undefined;
    try {
      current = sha256File(meta.path);
    } catch (e) {
      if (errCode(e) !== "ENOENT") return { ok: false, why: `cannot read ${meta.path}` };
    }
    if (!force) {
      if (meta.afterHash === undefined) return { ok: false, why: "the write never finished, so its result cannot be checked" };
      if (current === undefined) return { ok: false, why: `${meta.path} is gone since that write` };
      if (current !== meta.afterHash) return { ok: false, why: `${meta.path} changed since that write` };
    }
    try {
      if (!meta.hasBefore) {
        if (current !== undefined) rmSync(meta.path, { force: true });
      } else {
        const before = readFileSync(join(this.root, id, "before.bin"));
        mkdirSync(dirname(meta.path), { recursive: true });
        writeFileSync(meta.path, before);
      }
    } catch (e) {
      return { ok: false, why: `cannot restore ${meta.path}: ${e instanceof Error ? e.message : String(e)}` };
    }
    this.remove(id);
    return { ok: true, path: meta.path, deleted: !meta.hasBefore };
  }

  /** Drops records past their age, then the oldest until the total fits. */
  prune(): void {
    const now = this.now();
    for (const [id, e] of [...this.entries]) {
      if (now - e.meta.at > this.retentionMs) this.remove(id);
    }
    const byAge = [...this.entries.entries()].sort((a, b) => a[1].meta.at - b[1].meta.at);
    for (const [id, e] of byAge) {
      if (this.total <= this.maxBytes) break;
      this.remove(id);
    }
  }

  private remove(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.total -= entry.bytes;
    try {
      rmSync(join(this.root, id), { recursive: true, force: true });
    } catch {
      // The record is gone from the index even when its directory cannot be removed; the next scan drops it.
    }
  }

  private metaPath(id: string): string {
    return join(this.root, id, "meta.json");
  }

  /** Rebuilds the size index from disk: records from a previous process are kept across restarts. */
  private scan(): void {
    this.entries.clear();
    this.total = 0;
    let names: string[];
    try {
      names = readdirSync(this.root);
    } catch {
      return;
    }
    for (const id of names) {
      const dir = join(this.root, id);
      try {
        if (!statSync(dir).isDirectory()) continue;
        const raw = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as unknown;
        if (typeof raw !== "object" || raw === null) continue;
        const m = raw as Record<string, unknown>;
        if (m.id !== id || typeof m.at !== "number" || typeof m.path !== "string" || !isAbsolute(m.path) || typeof m.hasBefore !== "boolean") continue;
        const meta: UndoRecord = {
          id,
          at: m.at,
          ...(typeof m.sessionId === "string" ? { sessionId: m.sessionId } : {}),
          ...(typeof m.runId === "string" ? { runId: m.runId } : {}),
          path: m.path,
          hasBefore: m.hasBefore,
          ...(typeof m.afterHash === "string" ? { afterHash: m.afterHash } : {}),
        };
        const bytes = meta.hasBefore ? statSync(join(dir, "before.bin")).size : 0;
        this.entries.set(id, { meta, bytes });
        this.total += bytes;
      } catch {
        // A half-written or malformed record is not usable; leave it for the next prune.
      }
    }
  }
}
