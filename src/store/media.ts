/**
 * Content-addressed store for images the WebUI shows. Bytes live under the data dir, keyed by SHA-256, so an
 * image URL survives restarts and the same screenshot is stored once; the cap keeps the directory bounded.
 * Serving is a plain file read: a URL's content never changes, which is why it can be cached forever.
 */
import { createHash } from "node:crypto";
import { mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Raster formats only: an SVG served from rho's origin could run script. */
const EXT_BY_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/avif": "avif",
};

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

const HASH = /^[0-9a-f]{64}$/;
export const MEDIA_URL_PREFIX = "/media/";

const DEFAULTS = {
  maxBytes: 256 * 1024 * 1024,
  maxFiles: 2000,
  maxAgeMs: 30 * 24 * 60 * 60 * 1000,
  pruneIntervalMs: 60 * 60 * 1000,
};

/** What history and the web platform need: store an image and get back its URL path. */
export interface MediaStore {
  putImageBase64(data: string, mimeType: string): Promise<string | undefined>;
}

export interface MediaCacheOptions {
  maxBytes?: number;
  maxFiles?: number;
  maxAgeMs?: number;
  now?(): number;
}

export interface MediaHit {
  path: string;
  mime: string;
  size: number;
}

export class MediaCache implements MediaStore {
  private readonly o: Required<Omit<MediaCacheOptions, "now">> & { pruneIntervalMs: number; now(): number };
  private lastPrune = 0;
  private pruning: Promise<void> | undefined;

  constructor(private readonly dir: string, o: MediaCacheOptions = {}) {
    this.o = {
      maxBytes: o.maxBytes ?? DEFAULTS.maxBytes,
      maxFiles: o.maxFiles ?? DEFAULTS.maxFiles,
      maxAgeMs: o.maxAgeMs ?? DEFAULTS.maxAgeMs,
      pruneIntervalMs: DEFAULTS.pruneIntervalMs,
      now: o.now ?? Date.now,
    };
  }

  /** Stores an image and returns its `/media/<sha256>` path, or undefined for a format the WebUI will not show. */
  async putImageBase64(data: string, mimeType: string): Promise<string | undefined> {
    const ext = EXT_BY_MIME[mimeType.toLowerCase()];
    if (!ext || !data) return undefined;
    let bytes: Buffer;
    try {
      bytes = Buffer.from(data, "base64");
    } catch {
      return undefined;
    }
    if (!bytes.length) return undefined;
    return this.putBytes(bytes, ext);
  }

  private async putBytes(bytes: Buffer, ext: string): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    const hash = createHash("sha256").update(bytes).digest("hex");
    const path = join(this.dir, `${hash}.${ext}`);
    try {
      // "wx": an existing file already holds these exact bytes.
      await writeFile(path, bytes, { flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    this.pruneInBackground();
    return `${MEDIA_URL_PREFIX}${hash}`;
  }

  /** The file for a hash, or undefined when the hash is malformed, unknown, or no longer cached. */
  async resolve(rawHash: string): Promise<MediaHit | undefined> {
    const hash = rawHash.toLowerCase();
    if (!HASH.test(hash)) return undefined;
    for (const [ext, mime] of Object.entries(MIME_BY_EXT)) {
      const path = join(this.dir, `${hash}.${ext}`);
      try {
        const st = await stat(path);
        if (st.isFile()) return { path, mime, size: st.size };
      } catch {
        // try the next known extension
      }
    }
    return undefined;
  }

  /** Serves `/media/<sha256>`: validated hash, exact content type, and an immutable cache header. */
  async serve(rawHash: string): Promise<Response | undefined> {
    const hit = await this.resolve(rawHash);
    if (!hit) return undefined;
    return new Response(Bun.file(hit.path), {
      headers: {
        "Content-Type": hit.mime,
        "Content-Length": String(hit.size),
        // Content-addressed, but private to the owner: a shared cache must not serve it after logout.
        "Cache-Control": "private, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }

  /** Best effort and at most once per interval: pruning must never fail a request. */
  private pruneInBackground(): void {
    if (this.pruning) return;
    const now = this.o.now();
    if (now - this.lastPrune < this.o.pruneIntervalMs) return;
    this.lastPrune = now;
    this.pruning = this.prune().catch(() => {}).finally(() => { this.pruning = undefined; });
  }

  /** Deletes files past the age cap, then the oldest until the byte and file caps hold. */
  async prune(): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch {
      return;
    }
    const files: { path: string; size: number; mtime: number }[] = [];
    let total = 0;
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        const st = await stat(path);
        if (!st.isFile()) continue;
        files.push({ path, size: st.size, mtime: st.mtimeMs });
        total += st.size;
      } catch {
        // a concurrent prune may have removed it already
      }
    }
    const now = this.o.now();
    const keep: typeof files = [];
    for (const f of files) {
      if (now - f.mtime > this.o.maxAgeMs) {
        try { await unlink(f.path); total -= f.size; } catch { /* ignore */ }
      } else keep.push(f);
    }
    if (keep.length <= this.o.maxFiles && total <= this.o.maxBytes) return;
    keep.sort((a, b) => a.mtime - b.mtime);
    let count = keep.length;
    for (const f of keep) {
      if (count <= this.o.maxFiles && total <= this.o.maxBytes) break;
      try {
        await unlink(f.path);
        total -= f.size;
        count--;
      } catch {
        // ignore
      }
    }
  }
}
