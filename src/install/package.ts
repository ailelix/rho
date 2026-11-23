/**
 * Fetching an npx/uvx server's pinned package as files, for vetting (plan 5, task 11). npm tarballs
 * are gzipped ustar; PyPI wheels are zips (stored or deflated). Regular files only: a link, an
 * absolute path or a `..` entry refuses the whole archive. Nothing here runs.
 */
import { gunzipSync, inflateRawSync } from "node:zlib";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Staged } from "./fetch.ts";
import type { PinResult } from "./pin.ts";

const MiB = 1024 * 1024;
const ARCHIVE_LIMIT = 50 * MiB;

/** The pinned package a command names: `npx -y docs@1.0.0` → ("npm", "docs", "1.0.0"). */
function pinnedPackage(pin: PinResult): { registry: "npm" | "pypi"; name: string; version: string } | undefined {
  const words = pin.command.split(/\s+/).filter(Boolean).slice(1).filter((w) => !w.startsWith("-"));
  const pkg = words.find((w) => !w.startsWith(".") && !w.startsWith("/"));
  if (pkg === undefined) return undefined;
  const npm = /^(.+)@([^@]+)$/.exec(pkg);
  if (npm) return { registry: "npm", name: npm[1]!, version: npm[2]! };
  const pypi = /^(.+)==([^=]+)$/.exec(pkg);
  if (pypi) return { registry: "pypi", name: pypi[1]!, version: pypi[2]! };
  return undefined;
}

/** A regular file's bytes from a ustar archive, refusing anything that is not a plain in-archive file. */
function untar(buf: Buffer, dir: string): void {
  let at = 0;
  while (at + 512 <= buf.length) {
    const h = buf.subarray(at, at + 512);
    if (h.every((b) => b === 0)) return; // the end-of-archive marker
    const name = h.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const size = parseInt(h.subarray(124, 136).toString("utf8").trim(), 8);
    const type = String.fromCharCode(h[156]!);
    at += 512;
    const body = buf.subarray(at, at + size);
    at += size + ((512 - (size % 512)) % 512);
    if (type !== "0" && type !== "\0") throw new Error(`the archive holds a non-file entry, ${name}`);
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`the archive entry ${name} leaves it`);
    const to = join(dir, name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
  }
}

/** A regular file's bytes from a zip archive (stored and deflated entries). */
function unzip(buf: Buffer, dir: string): void {
  let at = 0;
  while (at + 30 <= buf.length) {
    if (buf.readUInt32LE(at) !== 0x04034b50) return; // past the local entries
    const method = buf.readUInt16LE(at + 8);
    const size = buf.readUInt32LE(at + 18);
    const nameLen = buf.readUInt16LE(at + 26);
    const extraLen = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 30, at + 30 + nameLen).toString("utf8");
    const data = buf.subarray(at + 30 + nameLen + extraLen, at + 30 + nameLen + extraLen + size);
    at += 30 + nameLen + extraLen + size;
    if (name === "" || name.endsWith("/")) continue; // a directory entry
    if (name.startsWith("/") || name.split("/").includes("..")) throw new Error(`the archive entry ${name} leaves it`);
    const body = method === 0 ? data : method === 8 ? inflateRawSync(data) : (() => { throw new Error(`the archive entry ${name} uses an unsupported compression`); })();
    const to = join(dir, name);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, body);
  }
}

/**
 * Fetches the pinned package's archive and writes its plain files into staging. The vetter then reads
 * them like a skill's. A package that cannot be fetched or parsed throws with the reason; the caller
 * shows `Vetting: has concerns` with it.
 */
export async function fetchPackage(o: { pin: PinResult; dataDir: string; id: string; fetch?: typeof fetch; signal?: AbortSignal }): Promise<Staged> {
  const pkg = pinnedPackage(o.pin);
  if (pkg === undefined) throw new Error("the command's package is not pinned to a version");

  const metaUrl = pkg.registry === "npm"
    ? `https://registry.npmjs.org/${pkg.name}/${pkg.version}`
    : `https://pypi.org/pypi/${pkg.name}/${pkg.version}/json`;
  const archiveUrl = await (async () => {
    const res = await (o.fetch ?? fetch)(metaUrl, ...(o.signal ? [{ signal: o.signal }] : []));
    if (!res.ok) throw new Error(`${pkg.registry} replied ${res.status} for ${pkg.name}@${pkg.version}`);
    const doc = (await res.json()) as { dist?: { tarball?: string }; urls?: { filename?: string; url?: string }[] };
    if (pkg.registry === "npm") {
      const t = doc.dist?.tarball;
      if (t === undefined) throw new Error("npm reported no tarball");
      return t;
    }
    // A pure-Python wheel when there is one, else the first wheel listed; the prompt names the file.
    const wheels = (doc.urls ?? []).filter((u) => u.filename?.endsWith(".whl"));
    const pick = wheels.find((u) => u.filename?.includes("py3-none-any")) ?? wheels[0];
    if (pick?.url === undefined) throw new Error("PyPI reported no wheel");
    return pick.url;
  })();

  const res = await (o.fetch ?? fetch)(archiveUrl, ...(o.signal ? [{ signal: o.signal }] : []));
  if (!res.ok) throw new Error(`the archive replied ${res.status}`);
  const body = Buffer.from(await res.arrayBuffer());
  const dir = join(o.dataDir, "staging", o.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // The limit is on the uncompressed content: a gzipped 51 MiB of zeros is tiny on the wire.
  const isTar = archiveUrl.endsWith(".tgz") || archiveUrl.endsWith(".tar.gz");
  const plain = isTar ? gunzipSync(body) : body;
  if (plain.length > ARCHIVE_LIMIT) {
    rmSync(dir, { recursive: true, force: true });
    throw new Error("The source is larger than 50 MiB; nothing was installed.");
  }
  if (isTar) untar(plain, dir);
  else unzip(plain, dir);
  return { dir, skills: [], skipped: [], commit: `${pkg.name}@${pkg.version}` };
}
