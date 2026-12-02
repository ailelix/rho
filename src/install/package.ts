/**
 * Fetching & unpacking archives and pinned npm/PyPI packages into staging.
 * Keeps size (50 MiB), entry-count (10,000), timeout (60 s), and path-traversal guards; skips symbolic/hard links
 * and records their names cleanly without failing the whole archive.
 */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { fetchUrl, withLimit, type Clock, type FetchResponseLike } from "./limits.ts";
import type { PinResult } from "./pin.ts";

export const MiB = 1024 * 1024;
export const ARCHIVE_LIMIT = 50 * MiB;
export const FETCH_SECONDS = 60;
const MAX_ENTRIES = 10_000;

export const TOO_BIG = "The source is larger than 50 MiB.";
export const TOO_SLOW = `The fetch took longer than ${FETCH_SECONDS} seconds.`;
export const TOO_MANY = "The archive has more than 10,000 entries.";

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
  if (name.includes("\0")) throw new Error(`the archive entry ${name} holds a null byte`);
  const slash = name.replace(/\\/g, "/");
  if (slash.startsWith("/")) throw new Error(`the archive entry ${name} leaves staging`);
  const trailingSlash = slash.endsWith("/") && slash.length > 1;
  let norm = posix.normalize(slash);
  if (norm === ".") norm = "";
  else if (norm.startsWith("./")) norm = norm.slice(2);
  if (norm === ".." || norm.startsWith("../") || norm.startsWith("/")) {
    throw new Error(`the archive entry ${name} leaves staging`);
  }
  if (trailingSlash && norm !== "" && !norm.endsWith("/")) norm += "/";
  return norm;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function parsePaxRecords(body: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < body.length) {
    const space = body.indexOf(0x20, pos);
    if (space === -1) throw new Error("the archive has an invalid PAX header");
    const lenStr = body.subarray(pos, space).toString("ascii");
    const len = Number.parseInt(lenStr, 10);
    if (!/^\d+$/.test(lenStr) || len <= space - pos + 1 || pos + len > body.length) {
      throw new Error("the archive has an invalid PAX header");
    }
    const rec = body.subarray(space + 1, pos + len);
    if (rec.at(-1) !== 0x0a) throw new Error("the archive has an invalid PAX header");
    const eq = rec.indexOf(0x3d);
    if (eq === -1) throw new Error("the archive has an invalid PAX header");
    const key = rec.subarray(0, eq).toString("utf8");
    const val = rec.subarray(eq + 1, -1).toString("utf8");
    out[key] = val;
    pos += len;
  }
  return out;
}

/** Extracts a tar buffer into `dir`, honouring PAX/GNU long metadata and skipping symlinks/hardlinks (recorded in `skipped`). Returns `{ files, skipped }`. */
export function extractTar(buf: Buffer, dir: string): { files: number; skipped: string[] } {
  let at = 0;
  let files = 0;
  let entries = 0;
  const seen = new Set<string>();
  const skipped: string[] = [];
  let pendingPax: Record<string, string> | undefined;
  let pendingLongName: string | undefined;
  let pendingLongLink: string | undefined;
  while (at + 512 <= buf.length) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) {
      if (!buf.subarray(at).every((b) => b === 0)) throw new Error("the archive holds data after its end marker");
      break;
    }
    if (!checksumOk(h)) throw new Error("the archive is not a valid tar (a header checksum does not match)");
    const rawName = h.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const type = String.fromCharCode(h[156]!);
    const isMeta = type === "x" || type === "g" || type === "L" || type === "K";
    let size = tarSize(h);
    if (!isMeta && pendingPax?.size !== undefined) {
      if (!/^\d+$/.test(pendingPax.size)) throw new Error("the archive has an invalid PAX size");
      const paxSize = Number(pendingPax.size);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) throw new Error("the archive has an invalid PAX size");
      size = paxSize;
    }
    at += 512;
    const body = buf.subarray(at, at + size);
    const entryLabel = pendingPax?.path ?? pendingLongName ?? (prefix === "" ? rawName : `${prefix}/${rawName}`);
    if (body.length < size) throw new Error(`the archive is truncated at ${entryLabel}`);
    at += size + ((512 - (size % 512)) % 512);
    if (++entries > MAX_ENTRIES) throw new Error(TOO_MANY);

    if (type === "x") {
      pendingPax = { ...pendingPax, ...parsePaxRecords(body) };
      continue;
    }
    if (type === "g") {
      const globalPax = parsePaxRecords(body);
      if (Object.hasOwn(globalPax, "path")) {
        throw new Error("the archive sets a global PAX path, which rho refuses");
      }
      continue;
    }
    if (type === "L") {
      pendingLongName = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (type === "K") {
      pendingLongLink = body.toString("utf8").replace(/\0+$/, "");
      continue;
    }

    const pax = pendingPax;
    const longName = pendingLongName;
    const longLink = pendingLongLink;
    pendingPax = undefined;
    pendingLongName = undefined;
    pendingLongLink = undefined;

    const effectiveLink = pax?.linkpath ?? longLink;
    if (effectiveLink !== undefined && effectiveLink.includes("\0")) {
      throw new Error("the archive holds a link target with a null byte");
    }

    const name = safeRelPath(pax?.path ?? longName ?? (prefix === "" ? rawName : `${prefix}/${rawName}`));
    if (type === "1" || type === "2") {
      if (name === "") throw new Error("the archive holds a link with no name");
      if (seen.has(name)) throw new Error(`the archive holds ${name} twice`);
      seen.add(name);
      skipped.push(name);
      continue;
    }
    if (type === "5" || name.endsWith("/")) continue;
    if (type !== "0" && type !== "\0") continue;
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

/** Extracts a stored/deflated zip archive into `dir` driven from the central directory, verifying local headers, spans, and CRC-32. */
export function extractZip(buf: Buffer, dir: string): { files: number; skipped: string[] } {
  if (buf.length < 22) throw new Error("the archive has no end record");
  const minEocd = Math.max(0, buf.length - 22 - 65535);
  let eocdAt = -1;
  let trailingCandidate = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50) continue;
    const commentLen = buf.readUInt16LE(i + 20);
    if (i + 22 + commentLen === buf.length) {
      eocdAt = i;
      break;
    }
    if (trailingCandidate === -1) trailingCandidate = i;
  }
  if (eocdAt === -1) {
    throw new Error(trailingCandidate !== -1 ? "the archive holds trailing data after its end record" : "the archive has no end record");
  }

  const diskNo = buf.readUInt16LE(eocdAt + 4);
  const cdDisk = buf.readUInt16LE(eocdAt + 6);
  const diskEntries = buf.readUInt16LE(eocdAt + 8);
  const count = buf.readUInt16LE(eocdAt + 10);
  const cdSize = buf.readUInt32LE(eocdAt + 12);
  const cdOffset = buf.readUInt32LE(eocdAt + 16);
  if (
    diskNo === 0xffff ||
    cdDisk === 0xffff ||
    diskEntries === 0xffff ||
    count === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error("the archive uses ZIP64, which rho cannot read");
  }
  if (diskNo !== 0 || cdDisk !== 0 || diskEntries !== count) {
    throw new Error("the archive uses multi-disk spans, which rho cannot read");
  }
  if (count > MAX_ENTRIES) throw new Error(TOO_MANY);
  if (cdOffset > eocdAt || cdOffset + cdSize !== eocdAt) {
    throw new Error("the archive's central directory is malformed or has trailing data");
  }

  interface ZipEntryMeta {
    name: string;
    method: number;
    crc: number;
    uncompressed: number;
    externalAttr: number;
    dataStart: number;
    dataEnd: number;
  }
  const cdEntries: ZipEntryMeta[] = [];
  const spans: { start: number; end: number }[] = [];
  const seen = new Set<string>();
  let cdAt = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let i = 0; i < count; i++) {
    if (cdAt + 46 > cdEnd || buf.readUInt32LE(cdAt) !== 0x02014b50) {
      throw new Error("the archive's central directory does not match its entries");
    }
    const cdFlags = buf.readUInt16LE(cdAt + 8);
    const cdMethod = buf.readUInt16LE(cdAt + 10);
    const cdCrc = buf.readUInt32LE(cdAt + 16);
    const cdComp = buf.readUInt32LE(cdAt + 20);
    const cdUncomp = buf.readUInt32LE(cdAt + 24);
    const nameLen = buf.readUInt16LE(cdAt + 28);
    const extraLen = buf.readUInt16LE(cdAt + 30);
    const commentLen = buf.readUInt16LE(cdAt + 32);
    const externalAttr = buf.readUInt32LE(cdAt + 38);
    const localOffset = buf.readUInt32LE(cdAt + 42);
    if (cdAt + 46 + nameLen + extraLen + commentLen > cdEnd) {
      throw new Error("the archive's central directory does not match its entries");
    }
    if ((cdFlags & 0x1) !== 0) throw new Error("the archive holds an encrypted entry");
    if ((cdFlags & 0x8) !== 0) throw new Error("the archive uses a data descriptor rho cannot read");
    if (cdComp === 0xffffffff || cdUncomp === 0xffffffff || localOffset === 0xffffffff) {
      throw new Error("the archive uses ZIP64, which rho cannot read");
    }
    const rawName = buf.subarray(cdAt + 46, cdAt + 46 + nameLen).toString("utf8");
    cdAt += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > cdOffset || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error("the archive's central directory points nowhere");
    }
    const lhFlags = buf.readUInt16LE(localOffset + 6);
    const lhMethod = buf.readUInt16LE(localOffset + 8);
    const lhCrc = buf.readUInt32LE(localOffset + 14);
    const lhComp = buf.readUInt32LE(localOffset + 18);
    const lhUncomp = buf.readUInt32LE(localOffset + 22);
    const lhNameLen = buf.readUInt16LE(localOffset + 26);
    const lhExtraLen = buf.readUInt16LE(localOffset + 28);
    if ((lhFlags & 0x1) !== 0) throw new Error("the archive holds an encrypted entry");
    if ((lhFlags & 0x8) !== 0) throw new Error("the archive uses a data descriptor rho cannot read");
    if (lhComp === 0xffffffff || lhUncomp === 0xffffffff) {
      throw new Error("the archive uses ZIP64, which rho cannot read");
    }
    const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
    const dataEnd = dataStart + lhComp;
    if (dataStart > cdOffset || dataEnd > cdOffset) {
      throw new Error(`the archive is truncated at ${rawName}`);
    }
    const localName = buf.subarray(localOffset + 30, localOffset + 30 + lhNameLen).toString("utf8");
    if (
      localName !== rawName ||
      lhMethod !== cdMethod ||
      lhComp !== cdComp ||
      lhUncomp !== cdUncomp ||
      lhCrc !== cdCrc
    ) {
      throw new Error("the archive's central directory does not match its entries");
    }
    if (rawName === "") throw new Error("the archive holds an entry with no name");
    const name = safeRelPath(rawName);
    if (name === "") throw new Error("the archive holds an entry with no name");
    if (!name.endsWith("/")) {
      if (seen.has(name)) throw new Error(`the archive holds ${name} twice`);
      seen.add(name);
    }
    spans.push({ start: localOffset, end: dataEnd });
    cdEntries.push({
      name,
      method: cdMethod,
      crc: cdCrc,
      uncompressed: cdUncomp,
      externalAttr,
      dataStart,
      dataEnd,
    });
  }
  if (cdAt !== cdEnd) throw new Error("the archive's central directory does not match its entries");

  if (spans.length > 0) {
    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i - 1]!.end > spans[i]!.start) {
        throw new Error("the archive holds overlapping entries");
      }
    }
    if (spans[0]!.start !== 0 || spans[spans.length - 1]!.end !== cdOffset || spans.some((s, i) => i > 0 && spans[i - 1]!.end !== s.start)) {
      throw new Error("the archive holds trailing or unreferenced data");
    }
  } else if (cdOffset !== 0) {
    throw new Error("the archive holds trailing or unreferenced data");
  }

  const skipped: string[] = [];
  let files = 0;
  let written = 0;
  for (const e of cdEntries) {
    if (((e.externalAttr >>> 16) & 0o170000) === 0o120000) {
      skipped.push(e.name);
      continue;
    }
    if (e.name.endsWith("/")) continue;
    const data = buf.subarray(e.dataStart, e.dataEnd);
    let body: Buffer;
    if (e.method === 0) body = Buffer.from(data);
    else if (e.method === 8) {
      try {
        body = inflateRawSync(data, { maxOutputLength: ARCHIVE_LIMIT - written + 1 });
      } catch (err) {
        if ((err as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new Error(TOO_BIG);
        throw new Error(`the archive entry ${e.name} does not inflate`);
      }
    } else {
      throw new Error(`the archive entry ${e.name} uses an unsupported compression`);
    }
    if (body.length !== e.uncompressed) throw new Error(`the archive entry ${e.name} does not match its recorded size`);
    if (crc32(body) !== e.crc) throw new Error(`the archive entry ${e.name} fails its CRC-32 check`);
    written += body.length;
    if (written > ARCHIVE_LIMIT) throw new Error(TOO_BIG);
    const to = join(dir, e.name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
    files++;
  }
  if (files === 0) throw new Error("the archive holds no files");
  return { files, skipped };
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
