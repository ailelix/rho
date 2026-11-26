/**
 * Fetching an npx/uvx server's pinned package as files, for vetting (plan 5, task 11). npm tarballs
 * are gzipped ustar; PyPI wheels are zips (stored or deflated). Regular files only: a link, an
 * absolute path or a `..` entry refuses the whole archive. Nothing here runs.
 */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Staged } from "./fetch.ts";
import { fetchHttps, withLimit, type Clock } from "./limits.ts";
import type { PinResult } from "./pin.ts";
import { hasControl } from "../utils/visible.ts";

const MiB = 1024 * 1024;
const ARCHIVE_LIMIT = 50 * MiB;
const FETCH_SECONDS = 60;
const MAX_ENTRIES = 10_000;

/** The uncompressed archive limit, applied to the bytes written as well as to the buffer. */
const TOO_BIG = "The source is larger than 50 MiB; nothing was installed.";
const TOO_SLOW = `The fetch took longer than ${FETCH_SECONDS} seconds; nothing was installed.`;
const TOO_MANY = "The archive has more than 10,000 entries; nothing was installed.";
const CONTROL_CHAR = "The source contains a file name with control characters; rho does not install it.";

/** Reads a response body with a hard cap, so a huge (or endless) archive is cut off while it streams. */
async function readBodyCapped(res: Response, max: number): Promise<Buffer> {
  if (res.body === null) {
    const buf = Buffer.from(await res.arrayBuffer());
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

/** A ustar header's stored checksum, as the octal string the header holds. */
function checksumOk(h: Buffer): boolean {
  const stored = parseInt(h.subarray(148, 156).toString("utf8").replace(/\0.*$/, "").trim(), 8);
  if (Number.isNaN(stored)) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return sum === stored;
}

/** A header's size field: octal as written, or GNU base-256; anything else is refused. */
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

/** A regular file's bytes from a ustar archive; any other shape is refused, never skipped silently. */
function untar(buf: Buffer, dir: string): void {
  let at = 0;
  let files = 0;
  let entries = 0;
  const seen = new Set<string>();
  while (at + 512 <= buf.length) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) {
      // The end-of-archive marker: anything after it but zeros means a malformed archive, not an end.
      if (!buf.subarray(at).every((b) => b === 0)) throw new Error("the archive holds data after its end marker");
      break;
    }
    if (!checksumOk(h)) throw new Error("the archive is not a valid tar (a header checksum does not match)");
    const rawName = h.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const prefix = h.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = prefix === "" ? rawName : `${prefix}/${rawName}`;
    const size = tarSize(h);
    const type = String.fromCharCode(h[156]!);
    at += 512;
    const body = buf.subarray(at, at + size);
    if (body.length < size) throw new Error(`the archive is truncated at ${name}`);
    at += size + ((512 - (size % 512)) % 512);
    if (++entries > MAX_ENTRIES) throw new Error(TOO_MANY);
    if (hasControl(name)) throw new Error(CONTROL_CHAR);
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`the archive entry ${name} leaves it`);
    if (type === "5") continue; // a directory holds nothing; the files under it make their own
    if (type !== "0" && type !== "\0") throw new Error(`the archive holds a non-file entry, ${name}`);
    if (name === "") throw new Error("the archive holds a file with no name");
    if (name.endsWith("/")) continue;
    if (seen.has(name)) throw new Error(`the archive holds ${name} twice`);
    seen.add(name);
    files++;
    const to = join(dir, name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
  }
  // Leftover bytes that are neither a full header nor zeros are a truncated archive, not an end.
  if (at < buf.length && !buf.subarray(at).every((b) => b === 0)) throw new Error("the archive is truncated");
  if (files === 0) throw new Error("the archive holds no files");
}

/** A regular file's bytes from a zip archive (stored and deflated entries); the central directory must agree. */
function unzip(buf: Buffer, dir: string): void {
  const localEntries: string[] = [];
  const seen = new Set<string>();
  let files = 0;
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
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
    const data = buf.subarray(at + 30 + nameLen + extraLen, at + 30 + nameLen + extraLen + size);
    if (data.length < size) throw new Error(`the archive is truncated at ${name}`);
    at += 30 + nameLen + extraLen + size;
    if (localEntries.length + 1 > MAX_ENTRIES) throw new Error(TOO_MANY);
    if (name === "") throw new Error("the archive holds an entry with no name");
    if (hasControl(name)) throw new Error(CONTROL_CHAR);
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`the archive entry ${name} leaves it`);
    if (seen.has(name)) throw new Error(`the archive holds ${name} twice`);
    seen.add(name);
    localEntries.push(name);
    if (name.endsWith("/")) continue; // a directory entry: listed, never written
    files++;
    let body: Buffer;
    if (method === 0) body = Buffer.from(data);
    else if (method === 8) {
      // Bounded by what the whole archive may write: a small deflated entry cannot expand past it.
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
  }
  if (files === 0) throw new Error("the archive holds no files");
  // The central directory: every local entry listed once, at the offset it was found at; then the
  // end record. Junk or a disagreement refuses the whole archive.
  const centralNames: string[] = [];
  while (at + 46 <= buf.length && buf.readUInt32LE(at) === 0x02014b50) {
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const offset = buf.readUInt32LE(at + 42);
    const name = buf.subarray(at + 46, at + 46 + nameLen).toString("utf8");
    if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) throw new Error("the archive's central directory points nowhere");
    const localNameLen = buf.readUInt16LE(offset + 26);
    const localName = buf.subarray(offset + 30, offset + 30 + localNameLen).toString("utf8");
    if (localName !== name) throw new Error("the archive's central directory does not match its entries");
    centralNames.push(name);
    at += 46 + nameLen + extraLen + commentLen;
  }
  if (at + 22 > buf.length || buf.readUInt32LE(at) !== 0x06054b50) throw new Error("the archive has no end record");
  const count = buf.readUInt16LE(at + 10);
  if (count !== centralNames.length || count !== localEntries.length) throw new Error("the archive's entry count does not match its end record");
  const a = [...localEntries].sort();
  const b = [...centralNames].sort();
  if (a.length !== b.length || a.some((n, i) => n !== b[i])) throw new Error("the archive's central directory does not match its entries");
}

/**
 * Fetches the pinned package's archive and writes its plain files into staging. The vetter then reads
 * them like a skill's. A package that cannot be fetched or parsed throws with the reason; the caller
 * shows `Vetting: has concerns` with it.
 */
export async function fetchPackage(o: {
  pin: PinResult; dataDir: string; id: string; fetch?: typeof fetch; signal?: AbortSignal; clock?: Clock;
}): Promise<Staged & { archiveFile: string }> {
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
    const metaRes = await fetchHttps(metaUrl, { ...(o.fetch ? { fetch: o.fetch } : {}), signal });
    if (!metaRes.ok) throw new Error(`${pkg.registry} replied ${metaRes.status} for ${pkg.name}@${pkg.version}`);
    const metaBuf = await readBodyCapped(metaRes, ARCHIVE_LIMIT);
    const doc = JSON.parse(metaBuf.toString("utf8")) as { dist?: { tarball?: string }; urls?: { filename?: string; url?: string }[] };
    let pickedUrl: string;
    let pickedFile: string;
    if (pkg.registry === "npm") {
      const t = doc.dist?.tarball;
      if (t === undefined) throw new Error("npm reported no tarball");
      pickedUrl = t;
      try { pickedFile = basename(new URL(t).pathname) || `${pkg.name}-${pkg.version}.tgz`; } catch { pickedFile = `${pkg.name}-${pkg.version}.tgz`; }
    } else {
      // uv prefers a platform wheel when a release has one, so only a release with exactly one wheel, a
      // `none-any` one, is the code that runs; an sdist-only release stays as it is.
      const wheels = (doc.urls ?? []).filter((u) => u.filename?.endsWith(".whl"));
      if (wheels.length > 1 || (wheels.length === 1 && !wheels[0]!.filename!.endsWith("-none-any.whl"))) throw new NotVetted("its release has platform-specific or several wheels");
      const pick = wheels[0];
      if (pick?.url === undefined) throw new Error("PyPI reported no wheel");
      pickedUrl = pick.url;
      pickedFile = pick.filename ?? basename(pickedUrl);
    }

    const res = await fetchHttps(pickedUrl, { ...(o.fetch ? { fetch: o.fetch } : {}), signal });
    if (!res.ok) throw new Error(`the archive replied ${res.status}`);
    // The wire is capped too: the body is never read past the limit, whatever the headers say.
    const raw = await readBodyCapped(res, ARCHIVE_LIMIT);
    return { archiveUrl: pickedUrl, archiveFile: pickedFile, body: raw };
  });

  const dir = join(o.dataDir, "staging", o.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    // The limit is on the uncompressed content: a gzipped 51 MiB of zeros is tiny on the wire, so
    // the decompressor itself is bounded (a small bomb would otherwise allocate on the way to the check).
    const isTar = archiveUrl.endsWith(".tgz") || archiveUrl.endsWith(".tar.gz");
    let plain: Buffer;
    if (isTar) {
      try {
        plain = gunzipSync(body, { maxOutputLength: ARCHIVE_LIMIT + 1 });
      } catch (e) {
        if ((e as { code?: string }).code === "ERR_BUFFER_TOO_LARGE") throw new Error(TOO_BIG);
        throw new Error("the archive is not a valid gzip file");
      }
    } else plain = body;
    if (plain.length > ARCHIVE_LIMIT) throw new Error(TOO_BIG);
    if (isTar) untar(plain, dir);
    else unzip(plain, dir);
    if (pkg.registry === "npm") npxCommandProblem(dir, pkg.name);
  } catch (e) {
    // A refused archive leaves nothing half-written behind.
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, skills: [], skipped: [], commit: `${pkg.name}@${pkg.version}`, archiveFile };
}

/** The package's command is not what `npx` / `uvx` would run: it is shown as `not vetted` with this reason, never vetted. */
export class NotVetted extends Error {}

/** Shell builtins and keywords: `npx` runs through `sh`, so a bin with one of these names runs the builtin, not the package. */
const SHELL_WORDS = new Set([
  ".", ":", "[", "alias", "bg", "break", "builtin", "cd", "command", "continue", "declare", "eval", "exec", "exit", "export",
  "fg", "getopts", "hash", "jobs", "kill", "local", "read", "readonly", "return", "set", "shift", "source", "test", "times",
  "trap", "type", "typeset", "ulimit", "umask", "unalias", "unset", "wait",
  "if", "then", "else", "elif", "fi", "case", "esac", "for", "while", "until", "do", "done", "function", "select", "time", "!",
]);

/**
 * Without `-p`, `npx <pkg>` runs the package's one bin: `bin` as a string (named for the unscoped package), a lone
 * entry, or else the entry named like the package. Throws NotVetted unless that bin exists, is not named like a shell
 * builtin, and points at a regular file inside the staged package.
 */
function npxCommandProblem(dir: string, name: string): void {
  // npm's tarballs hold the package under `package/`; an older one may use another single top directory.
  const tops = readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
  const root = existsSync(join(dir, "package", "package.json")) ? join(dir, "package")
    : tops.length === 1 && existsSync(join(dir, tops[0]!, "package.json")) ? join(dir, tops[0]!)
      : dir;
  let bin: unknown;
  try {
    bin = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { bin?: unknown }).bin;
  } catch { /* no readable package.json: no bin */ }
  const unscoped = name.replace(/^@[^/]+\//, "");
  let run: { name: string; target: string } | undefined;
  if (typeof bin === "string") run = { name: unscoped, target: bin };
  else if (bin !== null && typeof bin === "object" && !Array.isArray(bin)) {
    const entries = Object.entries(bin as Record<string, unknown>);
    const one = entries.length === 1 ? entries[0] : entries.find(([k]) => k === unscoped);
    if (one !== undefined && typeof one[1] === "string") run = { name: one[0], target: one[1] };
  }
  if (run === undefined) throw new NotVetted("has no command npx would run");
  if (SHELL_WORDS.has(run.name)) throw new NotVetted("its command is named after a shell builtin");
  const file = resolve(root, run.target);
  let regular = false;
  try { regular = file.startsWith(root + sep) && lstatSync(file).isFile(); } catch { /* missing */ }
  if (!regular) throw new NotVetted("its command's file is missing");
}
