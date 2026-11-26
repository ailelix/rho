/**
 * Fetching & unpacking archives and pinned npm/PyPI packages into staging.
 * Keeps size (50 MiB), entry-count (10,000), timeout (60 s), and path-traversal guards; skips symbolic/hard links
 * and records their names cleanly without failing the whole archive.
 */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fetchUrl, withLimit, type Clock, type FetchResponseLike } from "./limits.ts";
import type { PinResult } from "./pin.ts";

export const MiB = 1024 * 1024;
export const ARCHIVE_LIMIT = 50 * MiB;
export const FETCH_SECONDS = 60;
const MAX_ENTRIES = 10_000;

export const TOO_BIG = "The source is larger than 50 MiB; nothing was installed.";
export const TOO_SLOW = `The fetch took longer than ${FETCH_SECONDS} seconds; nothing was installed.`;
export const TOO_MANY = "The archive has more than 10,000 entries; nothing was installed.";

/** Reads a response body with a hard cap so oversized responses abort while streaming. */
export async function readBodyCapped(res: FetchResponseLike & { arrayBuffer?(): Promise<ArrayBuffer> }, max: number): Promise<Buffer> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer!());
    if (buf.length > max) throw new Error(TOO_BIG);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new Error(TOO_BIG);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function checksumOk(h: Buffer): boolean {
  const stored = parseInt(h.subarray(148, 156).toString("utf8").replace(/\0.*$/, "").trim(), 8);
  if (Number.isNaN(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return sum === stored;
}

function tarSize(h: Buffer): number {
  const raw = h.subarray(124, 136);
  if ((raw[0]! & 0x80) !== 0) {
    let n = BigInt(raw[0]! & 0x7f);
    for (let i = 1; i < raw.length; i++) n = (n << 8n) | BigInt(raw[i]!);
    if (n > BigInt(ARCHIVE_LIMIT)) throw new Error(TOO_BIG);
    return Number(n);
  }
  const text = raw.toString("utf8").replace(/\0.*$/, "").trim();
  const size = text === "" ? 0 : parseInt(text, 8);
  if (Number.isNaN(size) || size < 0) throw new Error("the archive has a size that is not a number");
  return size;
}

function safeRelPath(name: string): string {
  const norm = name.replace(/\\/g, "/");
  if (norm.startsWith("/") || norm.split("/").includes("..")) {
    throw new Error(`the archive entry ${name} leaves staging`);
  }
  return norm;
}

/** Extracts a tar buffer into `dir`, skipping symlinks/hardlinks (recorded in `skipped`). Returns `{ files, skipped }`. */
export function extractTar(buf: Buffer, dir: string): { files: number; skipped: string[] } {
  let at = 0;
  let files = 0;
  let entries = 0;
  const seen = new Set<string>();
  const skipped: string[] = [];
  while (at + 512 <= buf.length) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) {
      if (!buf.subarray(at).every((b) => b === 0)) throw new Error("the archive holds data after its end marker");
      break;
    }
    if (!checksumOk(h)) throw new Error("the archive is not a valid tar (a header checksum does not match)");
    const rawName = h.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = safeRelPath(prefix === "" ? rawName : `${prefix}/${rawName}`);
    const size = tarSize(h);
    const type = String.fromCharCode(h[156]!);
    at += 512;
    const body = buf.subarray(at, at + size);
    if (body.length < size) throw new Error(`the archive is truncated at ${name}`);
    at += size + ((512 - (size % 512)) % 512);
    if (++entries > MAX_ENTRIES) throw new Error(TOO_MANY);
    if (type === "1" || type === "2") {
      skipped.push(name);
      continue;
    }
    if (type === "5" || name.endsWith("/")) continue;
    if (type !== "0" && type !== "\0") continue; // skip PAX/metadata headers safely
    if (name === "") throw new Error("the archive holds a file with no name");
    if (seen.has(name)) throw new Error(`the archive holds ${name} twice`);
    seen.add(name);
    files++;
    const to = join(dir, name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
  }
  if (at < buf.length && !buf.subarray(at).every((b) => b === 0)) throw new Error("the archive is truncated");
  if (files === 0) throw new Error("the archive holds no files");
  return { files, skipped };
}

/** Decompresses gzipped data within ARCHIVE_LIMIT and extracts its ustar entries. */
export function extractTarGz(gzipped: Buffer, dir: string): { files: number; skipped: string[] } {
  let plain: Buffer;
  try {
    plain = gunzipSync(gzipped, { maxOutputLength: ARCHIVE_LIMIT + 1 });
  } catch (e) {
    if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new Error(TOO_BIG);
    throw new Error("the archive is not a valid gzip file");
  }
  if (plain.length > ARCHIVE_LIMIT) throw new Error(TOO_BIG);
  return extractTar(plain, dir);
}

/** Extracts a stored/deflated zip archive into `dir`, skipping symlinks cleanly and checking central directory integrity. */
export function extractZip(buf: Buffer, dir: string): { files: number; skipped: string[] } {
  const localEntries: string[] = [];
  const writtenFiles = new Set<string>();
  const seen = new Set<string>();
  const skipped: string[] = [];
  let written = 0;
  let at = 0;
  for (;;) {
    if (at + 30 > buf.length) break;
    if (buf.readUInt32LE(at) !== 0x04034b50) break;
    const flags = buf.readUInt16LE(at + 6);
    if ((flags & 0x1) !== 0) throw new Error("the archive holds an encrypted entry");
    if ((flags & 0x8) !== 0) throw new Error("the archive uses a data descriptor rho cannot read");
    const method = buf.readUInt16LE(at + 8);
    const size = buf.readUInt32LE(at + 18);
    const uncompressed = buf.readUInt32LE(at + 22);
    if (size === 0xffffffff || uncompressed === 0xffffffff) throw new Error("the archive uses ZIP64, which rho cannot read");
    const nameLen = buf.readUInt16LE(at + 26);
    const extraLen = buf.readUInt16LE(at + 28);
    const rawName = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
    const data = buf.subarray(at + 30 + nameLen + extraLen, at + 30 + nameLen + extraLen + size);
    if (data.length < size) throw new Error(`the archive is truncated at ${rawName}`);
    at += 30 + nameLen + extraLen + size;
    if (localEntries.length + 1 > MAX_ENTRIES) throw new Error(TOO_MANY);
    if (rawName === "") throw new Error("the archive holds an entry with no name");
    const name = safeRelPath(rawName);
    if (seen.has(name)) throw new Error(`the archive holds ${name} twice`);
    seen.add(name);
    localEntries.push(rawName);
    if (name.endsWith("/")) continue;
    let body: Buffer;
    if (method === 0) body = Buffer.from(data);
    else if (method === 8) {
      try {
        body = inflateRawSync(data, { maxOutputLength: ARCHIVE_LIMIT - written + 1 });
      } catch (e) {
        if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new Error(TOO_BIG);
        throw new Error(`the archive entry ${name} does not inflate`);
      }
    } else throw new Error(`the archive entry ${name} uses an unsupported compression`);
    if (uncompressed !== 0 && body.length !== uncompressed) throw new Error(`the archive entry ${name} does not match its recorded size`);
    written += body.length;
    if (written > ARCHIVE_LIMIT) throw new Error(TOO_BIG);
    const to = join(dir, name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
    writtenFiles.add(name);
  }
  const centralNames: string[] = [];
  while (at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50) {
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const externalAttr = buf.readUInt32LE(at + 38);
    const offset = buf.readUInt32LE(at + 42);
    const rawName = buf.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) throw new Error("the archive's central directory points nowhere");
    const localNameLen = buf.readUInt16LE(offset + 26);
    const localName = buf.subarray(offset + 30, offset + 30 + localNameLen).toString("utf8");
    if (localName !== rawName) throw new Error("the archive's central directory does not match its entries");
    // Unix symlink mode (0120000): strip the placeholder file written during local scan and report skipped.
    if (((externalAttr >>> 16) & 0o170000) === 0o120000) {
      const name = safeRelPath(rawName);
      if (writtenFiles.delete(name)) try { unlinkSync(join(dir, name)); } catch { /* removed */ }
      skipped.push(name);
    }
    centralNames.push(rawName);
    at += 46 + nameLen + extraLen + commentLen;
  }
  if (at + 22 > buf.length || buf.readUInt32LE(at) !== 0x06054b50) throw new Error("the archive has no end record");
  const count = buf.readUInt16LE(at + 10);
  if (count !== centralNames.length || count !== localEntries.length) throw new Error("the archive's entry count does not match its end record");
  const a = [...localEntries].sort();
  const b = [...centralNames].sort();
  if (a.length !== b.length || a.some((n, i) => n !== b[i])) throw new Error("the archive's central directory does not match its entries");
  if (writtenFiles.size === 0) throw new Error("the archive holds no files");
  return { files: writtenFiles.size, skipped };
}

export interface StagedPackage {
  dir: string;
  commit: string;
  archiveFile: string;
  skipped: string[];
  fileCount: number;
}

/** Downloads and unpacks a pinned npm or PyPI package archive into `dir`. */
export async function fetchPackage(o: {
  pin: PinResult;
  dir?: string;
  dataDir?: string;
  id?: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  clock?: Clock;
}): Promise<StagedPackage> {
  const pkg = o.pin.package;
  if (pkg === undefined) throw new Error("the command's package is not pinned to a version");

  const metaUrl = pkg.registry === "npm"
    ? `https://registry.npmjs.org/${pkg.name}/${pkg.version}`
    : `https://pypi.org/pypi/${pkg.name}/${pkg.version}/json`;
  const limit = {
    ms: FETCH_SECONDS * 1000,
    tooSlow: TOO_SLOW,
    ...(o.signal ? { signal: o.signal } : {}),
    ...(o.clock ? { clock: o.clock } : {}),
  };

  const { archiveUrl, archiveFile, body } = await withLimit(limit, async (signal) => {
    const fetchFn = o.fetch as unknown as ((u: string, i: { signal?: AbortSignal; redirect: "manual" }) => Promise<FetchResponseLike & { arrayBuffer(): Promise<ArrayBuffer>; ok: boolean }>) | undefined;
    const metaRes = await fetchUrl(metaUrl, { ...(fetchFn ? { fetch: fetchFn } : {}), signal });
    if (!metaRes.ok) throw new Error(`${pkg.registry} replied ${metaRes.status} for ${pkg.name}@${pkg.version}`);
    const metaBuf = await readBodyCapped(metaRes, ARCHIVE_LIMIT);
    const doc = JSON.parse(metaBuf.toString("utf8")) as { dist?: { tarball?: string }; urls?: { filename?: string; url?: string; packagetype?: string }[] };
    let pickedUrl: string;
    let pickedFile: string;
    if (pkg.registry === "npm") {
      const t = doc.dist?.tarball;
      if (t === undefined) throw new Error("npm reported no tarball");
      pickedUrl = t;
      try { pickedFile = basename(new URL(t).pathname) || `${pkg.name}-${pkg.version}.tgz`; } catch { pickedFile = `${pkg.name}-${pkg.version}.tgz`; }
    } else {
      const urls = doc.urls ?? [];
      const wheels = urls.filter((u) => u.filename?.endsWith(".whl"));
      if (wheels.length > 1 || (wheels.length === 1 && !wheels[0]!.filename!.endsWith("-none-any.whl"))) {
        throw new Error("PyPI release has multiple or platform-specific wheels that cannot be safely inspected");
      }
      const anyWheel = wheels.length === 1 ? wheels[0] : undefined;
      const sdist = urls.find((u) => u.filename?.endsWith(".tar.gz") || u.filename?.endsWith(".tgz") || u.filename?.endsWith(".zip"));
      const pick = anyWheel ?? sdist;
      if (pick?.url === undefined) throw new Error("PyPI reported no downloadable archive");
      pickedUrl = pick.url;
      pickedFile = pick.filename ?? basename(pickedUrl);
    }

    const res = await fetchUrl(pickedUrl, { ...(fetchFn ? { fetch: fetchFn } : {}), signal });
    if (!res.ok) throw new Error(`the archive replied ${res.status}`);
    const raw = await readBodyCapped(res, ARCHIVE_LIMIT);
    return { archiveUrl: pickedUrl, archiveFile: pickedFile, body: raw };
  });

  const dir = o.dir ?? join(o.dataDir!, "staging", o.id ?? `${pkg.registry}-${pkg.name}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    let urlPath = archiveUrl;
    try { urlPath = new URL(archiveUrl).pathname; } catch { /* non-URL test name */ }
    const lower = (archiveFile || urlPath).toLowerCase();
    const isTar = lower.endsWith(".tgz") || lower.endsWith(".tar.gz");
    const isZip = lower.endsWith(".zip") || lower.endsWith(".whl");
    if (!isTar && !isZip) throw new Error(`Unsupported package archive format: ${archiveFile || archiveUrl}`);
    const extracted = isTar
      ? extractTarGz(body, dir)
      : extractZip(body, dir);
    return { dir, commit: `${pkg.name}@${pkg.version}`, archiveFile, skipped: extracted.skipped, fileCount: extracted.files };
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}
