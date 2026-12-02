import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractTar, extractZip, fetchPackage } from "../../src/install/package.ts";
import type { PinResult } from "../../src/install/pin.ts";
import { gunzipSync, gzipSync } from "node:zlib";

function testCrc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** A minimal ustar tar of regular files, gzipped — what npm's registry serves. */
function npmTarball(files: Record<string, string | Buffer>): Buffer {
  const header = (name: string, size: number) => {
    const h = Buffer.alloc(512);
    h.write(name, 0);                                       // name
    h.write("0000644\0", 100);                              // mode
    h.write("0000000\0", 108);                              // uid
    h.write("0000000\0", 116);                              // gid
    h.write(size.toString(8).padStart(11, "0") + "\0", 124); // size
    h.write("0".repeat(11) + "\0", 136);                    // mtime
    h.write("        ", 148);                               // checksum placeholder
    h.write("0", 156);                                      // typeflag: regular
    h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  };
  const chunks: Buffer[] = [];
  for (const [name, body] of Object.entries(files)) {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
    chunks.push(header(`package/${name}`, b.length), b, Buffer.alloc((512 - (b.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024)); // the end-of-archive marker
  return gzipSync(Buffer.concat(chunks));
}

/** A minimal zip (stored entries) — what a .whl is. */
function wheel(files: Record<string, string | Buffer>): Buffer {
  const local: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, body] of Object.entries(files)) {
    const b = Buffer.isBuffer(body) ? body : Buffer.from(body);
    const crc = testCrc32(b);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version
    lh.writeUInt16LE(0, 6);           // flags
    lh.writeUInt16LE(0, 8);           // method: stored
    lh.writeUInt32LE(crc, 14);        // crc-32
    lh.writeUInt32LE(b.length, 18);   // compressed
    lh.writeUInt32LE(b.length, 22);   // uncompressed
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    local.push(lh, Buffer.from(name), b);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(0, 6); ch.writeUInt16LE(0, 8);
    ch.writeUInt32LE(crc, 16);        // crc-32
    ch.writeUInt32LE(b.length, 20);   // compressed
    ch.writeUInt32LE(b.length, 24);   // uncompressed
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, Buffer.from(name));
    offset += 30 + name.length + b.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}

const npmPin = (name: string, version = "1.0.0"): PinResult => ({
  command: `npx -y ${name}@${version}`, pinned: true, note: "", package: { registry: "npm", name, version },
});
const pypiPin = (name: string, version = "1.0.0"): PinResult => ({
  command: `uvx ${name}==${version}`, pinned: true, note: "", package: { registry: "pypi", name, version },
});

describe("fetchPackage", () => {
  test("an npm tarball is staged as plain files", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const tarball = npmTarball({ "package.json": JSON.stringify({ name: "docs", bin: "index.js" }), "index.js": "console.log(1)\n", "lib/x.py": "print(1)\n" });
      const pin = npmPin("docs");
      const staged = await fetchPackage({
        pin, dataDir, id: "n1",
        fetch: (async (url: string) => {
          if (url === "https://registry.npmjs.org/docs/1.0.0") return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs/-/docs-1.0.0.tgz" } }));
          return new Response(new Uint8Array(tarball));
        }) as unknown as typeof fetch,
      });
      expect(staged.dir.startsWith(join(dataDir, "staging"))).toBe(true);
      expect(staged.archiveFile).toBe("docs-1.0.0.tgz");
      expect(readFileSync(join(staged.dir, "package", "index.js"), "utf8")).toContain("console.log");
      expect(readFileSync(join(staged.dir, "package", "lib", "x.py"), "utf8")).toContain("print");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a wheel is staged as plain files", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const whl = wheel({ "docs/__init__.py": "x = 1\n", "docs/server.py": "print(2)\n" });
      const pin = pypiPin("docs");
      const staged = await fetchPackage({
        pin, dataDir, id: "w1",
        fetch: (async (url: string) => {
          if (url === "https://pypi.org/pypi/docs/1.0.0/json") return new Response(JSON.stringify({ urls: [{ filename: "docs-1.0.0-py3-none-any.whl", url: "https://files.example/whl" }] }));
          return new Response(new Uint8Array(whl));
        }) as unknown as typeof fetch,
      });
      expect(staged.archiveFile).toBe("docs-1.0.0-py3-none-any.whl");
      expect(readFileSync(join(staged.dir, "docs", "__init__.py"), "utf8")).toContain("x = 1");
      expect(readFileSync(join(staged.dir, "docs", "server.py"), "utf8")).toContain("print(2)");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("absolute paths and .. entries in an archive are refused, while tar symlinks are skipped and recorded", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const bad = (() => {
        const h = Buffer.alloc(512);
        h.write("package/../../evil", 0);
        h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
        h.write("00000000000\0", 124); h.write("0".repeat(11) + "\0", 136);
        h.write("2", 156);
        h.write("ustar\0", 257); h.write("00", 263);
        return gzipSync(Buffer.concat([h, Buffer.alloc(1024)]));
      })();
      await expect(fetchPackage({
        pin: npmPin("evil"), dataDir, id: "b1",
        fetch: (async () => new Response(new Uint8Array(bad))) as unknown as typeof fetch,
      })).rejects.toThrow();
      expect(existsSync(join(dataDir, "staging", "b1"))).toBe(false);

      const tarWithLink = (() => {
        const header = (name: string, size: number, type = "0") => {
          const h = Buffer.alloc(512);
          h.write(name, 0); h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
          h.write(size.toString(8).padStart(11, "0") + "\0", 124); h.write("0".repeat(11) + "\0", 136);
          h.write("        ", 148); h.write(type, 156);
          if (type === "2") h.write("/etc/passwd", 157);
          h.write("ustar\0", 257); h.write("00", 263);
          let sum = 0; for (const b of h) sum += b;
          h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
          return h;
        };
        const file = Buffer.from("ok");
        return gzipSync(Buffer.concat([
          header("package/ok.txt", file.length, "0"), file, Buffer.alloc(512 - file.length),
          header("package/sym", 0, "2"),
          Buffer.alloc(1024),
        ]));
      })();
      const res = await fetchPackage({
        pin: npmPin("sym"), dataDir, id: "b1-sym",
        fetch: (async (url: string) => url.includes("/1.0.0")
          ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/sym.tgz" } }))
          : new Response(new Uint8Array(tarWithLink))) as unknown as typeof fetch,
      });
      expect(res.skipped).toEqual(["package/sym"]);
      expect(existsSync(join(res.dir, "package", "sym"))).toBe(false);
      expect(readFileSync(join(res.dir, "package", "ok.txt"), "utf8")).toBe("ok");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("an archive over 50 MiB is refused, and nothing is left behind", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const big = Buffer.alloc(51 * 1024 * 1024, 0x78);
      const pin = npmPin("big");
      const tarball = npmTarball({ "big.bin": big });
      await expect(fetchPackage({
        pin, dataDir, id: "b2",
        fetch: (async (url: string) =>
          url.includes("/1.0.0")
            ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/big.tgz" } }))
            : new Response(new Uint8Array(tarball))) as unknown as typeof fetch,
      })).rejects.toThrow(/larger than 50 MiB/);
      expect(existsSync(join(dataDir, "staging", "b2"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a small gzip bomb is cut off by the decompressor, not decompressed first", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      // 60 MiB of zeros is under a kilobyte on the wire; the limit must stop the decompression.
      const bomb = gzipSync(Buffer.alloc(60 * 1024 * 1024));
      expect(bomb.length).toBeLessThan(1024 * 1024);
      const pin = npmPin("bomb");
      await expect(fetchPackage({
        pin, dataDir, id: "b3",
        fetch: (async (url: string) =>
          url.includes("/1.0.0")
            ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/bomb.tgz" } }))
            : new Response(new Uint8Array(bomb))) as unknown as typeof fetch,
      })).rejects.toThrow(/larger than 50 MiB/);
      expect(existsSync(join(dataDir, "staging", "b3"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("the wire body is capped while it streams", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      let cancelled = false;
      const chunk = new Uint8Array(1024 * 1024);
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          sent++;
          if (sent > 60) { c.close(); return; }
          c.enqueue(chunk);
        },
        cancel() { cancelled = true; },
      });
      const pin = npmPin("stream");
      await expect(fetchPackage({
        pin, dataDir, id: "b4",
        fetch: (async (url: string) =>
          url.includes("/1.0.0")
            ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/stream.tgz" } }))
            : new Response(body)) as unknown as typeof fetch,
      })).rejects.toThrow(/larger than 50 MiB/);
      expect(cancelled).toBe(true);
      expect(sent).toBeLessThan(60); // it never read the whole body
      expect(existsSync(join(dataDir, "staging", "b4"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a zero block before the end, with data after it, is refused rather than read as the end", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const good = npmTarball({ "a.txt": "a" });
      const raw = Buffer.from(gunzipSync(good));
      // 512 zeros, then a valid-looking header: the walk must not stop silently there.
      const broken = gzipSync(Buffer.concat([raw.subarray(0, 1024), Buffer.alloc(512), raw.subarray(0, 512)]));
      const pin = npmPin("zero");
      await expect(fetchPackage({
        pin, dataDir, id: "b5",
        fetch: (async (url: string) =>
          url.includes("/1.0.0")
            ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/zero.tgz" } }))
            : new Response(new Uint8Array(broken))) as unknown as typeof fetch,
      })).rejects.toThrow(/after its end marker|not a valid tar/);
      expect(existsSync(join(dataDir, "staging", "b5"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a short tar entry is refused, and the ustar prefix is part of the path", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const header = (name: string, size: number, prefix = "") => {
        const h = Buffer.alloc(512);
        h.write(name, 0);
        h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
        h.write(size.toString(8).padStart(11, "0") + "\0", 124);
        h.write("0".repeat(11) + "\0", 136);
        h.write("        ", 148); h.write("0", 156);
        if (prefix !== "") h.write(prefix, 345);
        h.write("ustar\0", 257); h.write("00", 263);
        let sum = 0;
        for (const b of h) sum += b;
        h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
        return h;
      };
      const pin = npmPin("p");
      const fetchOf = (buf: Buffer) => (async (url: string) =>
        url.includes("/1.0.0")
          ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/p.tgz" } }))
          : new Response(new Uint8Array(buf))) as unknown as typeof fetch;
      // A header that claims more bytes than follow it.
      const short = gzipSync(Buffer.concat([header("a.txt", 1000), Buffer.from("tiny")]));
      await expect(fetchPackage({ pin, dataDir, id: "b8", fetch: fetchOf(short) })).rejects.toThrow(/truncated/);
      // Two entries with the same name under different ustar prefixes: distinct paths, both kept.
      const body = "x";
      const two = gzipSync(Buffer.concat([
        header("f", 1, "d1"), Buffer.from(body), Buffer.alloc(511),
        header("f", 1, "d2"), Buffer.from(body), Buffer.alloc(511),
        header("package.json", 17), Buffer.from('{"bin":"d1/f"}   '), Buffer.alloc(495),
        Buffer.alloc(1024),
      ]));
      const staged = await fetchPackage({ pin, dataDir, id: "b9", fetch: fetchOf(two) });
      expect(readFileSync(join(staged.dir, "d1", "f"), "utf8")).toBe("x");
      expect(readFileSync(join(staged.dir, "d2", "f"), "utf8")).toBe("x");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("trailing junk after the last tar entry, and a body that is no archive, are refused", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const pin = npmPin("j");
      const fetchOf = (buf: Buffer) => (async (url: string) =>
        url.includes("/1.0.0")
          ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/j.tgz" } }))
          : new Response(new Uint8Array(buf))) as unknown as typeof fetch;
      // A valid entry, then 100 non-zero bytes: neither a header nor an end.
      const good = Buffer.from(gunzipSync(npmTarball({ "a.txt": "a" })));
      const junk = gzipSync(Buffer.concat([good.subarray(0, 1024), Buffer.alloc(100, 0x41)]));
      await expect(fetchPackage({ pin, dataDir, id: "j1", fetch: fetchOf(junk) })).rejects.toThrow(/truncated/);
      // A body that is not gzip at all.
      const garbage = gzipSync(Buffer.from("not a tarball"));
      await expect(fetchPackage({ pin, dataDir, id: "j2", fetch: fetchOf(garbage) })).rejects.toThrow(/checksum|truncated|holds no files/);
      expect(existsSync(join(dataDir, "staging", "j1"))).toBe(false);
      expect(existsSync(join(dataDir, "staging", "j2"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a zip whose central directory disagrees with its entries is refused", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const good = wheel({ "docs/a.py": "x = 1\n" });
      const bad = Buffer.from(good);
      // The central directory's copy of the name, one byte changed.
      const centralAt = bad.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
      bad.write("e", centralAt + 46); // "docs/…" -> "eocs/…"
      const pin = pypiPin("docs");
      await expect(fetchPackage({
        pin, dataDir, id: "b6",
        fetch: (async (url: string) =>
          url.includes("/json") ? new Response(JSON.stringify({ urls: [{ filename: "d-1.0.0-py3-none-any.whl", url: "https://files.example/d.whl" }] })) : new Response(new Uint8Array(bad))) as unknown as typeof fetch,
      })).rejects.toThrow(/central directory does not match/);
      expect(existsSync(join(dataDir, "staging", "b6"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a zip using a data descriptor is refused, not read as empty", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const bad = Buffer.from(wheel({ "docs/a.py": "x = 1\n" }));
      bad.writeUInt16LE(0x8, 6); // the local header's general-purpose flags
      const pin = pypiPin("docs");
      await expect(fetchPackage({
        pin, dataDir, id: "b7",
        fetch: (async (url: string) =>
          url.includes("/json") ? new Response(JSON.stringify({ urls: [{ filename: "d-1.0.0-py3-none-any.whl", url: "https://files.example/d.whl" }] })) : new Response(new Uint8Array(bad))) as unknown as typeof fetch,
      })).rejects.toThrow(/data descriptor/);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("60 s withLimit bounds metadata and archive fetch; http:// tarball and redirect are allowed in v3", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const timers: { ms: number; fn: () => void }[] = [];
      const clock = { after: (ms: number, fn: () => void) => { timers.push({ ms, fn }); return () => {}; } };
      const slow = fetchPackage({
        pin: npmPin("slow"), dataDir, id: "t1", clock,
        fetch: (() => new Promise(() => {})) as unknown as typeof fetch,
      });
      await Promise.resolve();
      expect(timers.map((t) => t.ms)).toEqual([60_000]);
      timers[0]!.fn();
      await expect(slow).rejects.toThrow("The fetch took longer than 60 seconds.");

      const tarball = npmTarball({ "index.js": "1" });
      const res = await fetchPackage({
        pin: npmPin("http-tar"), dataDir, id: "h1",
        fetch: (async (url: string) => {
          if (url.includes("/1.0.0")) return new Response(JSON.stringify({ dist: { tarball: "http://mirror.example/a.tgz" } }));
          if (url === "http://mirror.example/a.tgz") return new Response(null, { status: 302, headers: { location: "https://cdn.example/a.tgz" } });
          return new Response(new Uint8Array(tarball));
        }) as unknown as typeof fetch,
      });
      expect(readFileSync(join(res.dir, "package", "index.js"), "utf8")).toBe("1");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a release with one none-any wheel or an sdist tarball is staged cleanly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const whl = wheel({ "a.py": "x=1\n" });
      const fetched: string[] = [];
      const staged = await fetchPackage({
        pin: pypiPin("docs"), dataDir, id: "w-any",
        fetch: (async (url: string) => {
          fetched.push(url);
          if (url.includes("/json")) {
            return new Response(JSON.stringify({
              urls: [{ filename: "docs-1.0.0-py2.py3-none-any.whl", url: "https://files.example/none-any.whl" }],
            }));
          }
          return new Response(new Uint8Array(whl));
        }) as unknown as typeof fetch,
      });
      expect(fetched[1]).toBe("https://files.example/none-any.whl");
      expect(staged.archiveFile).toBe("docs-1.0.0-py2.py3-none-any.whl");

      const sdist = npmTarball({ "setup.py": "print(1)\n" });
      const stagedSdist = await fetchPackage({
        pin: pypiPin("docs"), dataDir, id: "w-sdist",
        fetch: (async (url: string) => {
          if (url.includes("/json")) {
            return new Response(JSON.stringify({
              urls: [{ filename: "docs-1.0.0.tar.gz", url: "https://files.example/docs-1.0.0.tar.gz" }],
            }));
          }
          return new Response(new Uint8Array(sdist));
        }) as unknown as typeof fetch,
      });
      expect(stagedSdist.archiveFile).toBe("docs-1.0.0.tar.gz");
      expect(existsSync(join(stagedSdist.dir, "package", "setup.py"))).toBe(true);

      await expect(fetchPackage({
        pin: pypiPin("docs"), dataDir, id: "w-plat",
        fetch: (async () => new Response(JSON.stringify({
          urls: [{ filename: "docs-1.0.0-cp312-win_amd64.whl", url: "https://files.example/win.whl" }],
        }))) as unknown as typeof fetch,
      })).rejects.toThrow(/platform-specific/);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("archives over 10,000 entries are refused and zip Unix symlinks are skipped cleanly", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const files: Record<string, string> = {};
      for (let i = 0; i < 10_005; i++) files[`f${i}`] = "";
      const bigTar = npmTarball(files);
      await expect(fetchPackage({
        pin: npmPin("many"), dataDir, id: "m1",
        fetch: (async (url: string) => url.includes("/1.0.0")
          ? new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/many.tgz" } }))
          : new Response(new Uint8Array(bigTar))) as unknown as typeof fetch,
      })).rejects.toThrow("10,000 entries");
      expect(existsSync(join(dataDir, "staging", "m1"))).toBe(false);

      const z = Buffer.from(wheel({ "a.py": "x=1\n", sym: "/etc/passwd" }));
      const sig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
      const firstC = z.indexOf(sig);
      const secondC = z.indexOf(sig, firstC + 4);
      z.writeUInt32LE((0o120777 << 16) >>> 0, secondC + 38);
      const res = await fetchPackage({
        pin: pypiPin("symz"), dataDir, id: "z-sym",
        fetch: (async (url: string) => url.includes("/json")
          ? new Response(JSON.stringify({ urls: [{ filename: "symz-1.0.0-py3-none-any.whl", url: "https://files.example/s.whl" }] }))
          : new Response(new Uint8Array(z))) as unknown as typeof fetch,
      });
      expect(res.skipped).toEqual(["sym"]);
      expect(existsSync(join(res.dir, "sym"))).toBe(false);
      expect(readFileSync(join(res.dir, "a.py"), "utf8")).toBe("x=1\n");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  function tarHdr(name: string, size: number, type = "0"): Buffer {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("0".repeat(11) + "\0", 136);
    h.write("        ", 148); h.write(type, 156);
    h.write("ustar\0", 257); h.write("00", 263);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    return h;
  }

  function paxRec(key: string, val: string): Buffer {
    const rest = ` ${key}=${val}\n`;
    let len = Buffer.byteLength(rest) + 1;
    while (String(len).length + Buffer.byteLength(rest) !== len) len = String(len).length + Buffer.byteLength(rest);
    return Buffer.from(`${len}${rest}`, "utf8");
  }

  function tarEntry(name: string, body: Buffer, type = "0"): Buffer[] {
    return [tarHdr(name, body.length, type), body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  }

  test("extractTar honours PAX x (path/linkpath/size) and GNU L/K for the next entry only, refuses g path, and normalises names", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-tar-pax-"));
    try {
      const longFile = `package/${"sub/".repeat(25)}deep.txt`;
      const paxPayload = Buffer.concat([paxRec("path", longFile), paxRec("size", "5")]);
      const longGnuName = `package/${"gnu/".repeat(25)}file.txt`;
      const longLinkName = `package/${"lnk/".repeat(25)}sym`;
      const tar = Buffer.concat([
        ...tarEntry("PaxHeader/f1", paxPayload, "x"),
        ...tarEntry("short", Buffer.from("hello"), "0"), // ustar name/size overridden by PAX (size 5 matches)
        // GNU L + K for a symlink, then a regular file whose name shouldn't inherit either
        ...tarEntry("././@LongLink", Buffer.from(`${longLinkName}\0`), "L"),
        ...tarEntry("././@LongLink", Buffer.from("/etc/passwd\0"), "K"),
        ...tarEntry("ignored", Buffer.alloc(0), "2"),
        ...tarEntry("././@LongLink", Buffer.from(`${longGnuName}\0`), "L"),
        ...tarEntry("fallback", Buffer.from("gnu-ok"), "0"),
        ...tarEntry("plain.txt", Buffer.from("after"), "0"),
        Buffer.alloc(1024),
      ]);
      const out = extractTar(tar, dir);
      expect(out.files).toBe(3);
      expect(out.skipped).toEqual([longLinkName]);
      expect(readFileSync(join(dir, longFile), "utf8")).toBe("hello");
      expect(readFileSync(join(dir, longGnuName), "utf8")).toBe("gnu-ok");
      expect(readFileSync(join(dir, "plain.txt"), "utf8")).toBe("after");

      // PAX g setting path is refused.
      const globalTar = Buffer.concat([
        ...tarEntry("pax_global_header", paxRec("path", "evil.txt"), "g"),
        ...tarEntry("ok.txt", Buffer.from("x"), "0"),
        Buffer.alloc(1024),
      ]);
      expect(() => extractTar(globalTar, dir)).toThrow(/global PAX path/);

      // Normalized duplicate paths (./a.txt vs a/./../a.txt) are refused.
      const dupTar = Buffer.concat([
        ...tarEntry("./dup.txt", Buffer.from("1"), "0"),
        ...tarEntry("sub/../dup.txt", Buffer.from("2"), "0"),
        Buffer.alloc(1024),
      ]);
      expect(() => extractTar(dupTar, dir)).toThrow(/twice/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("extractZip is CD-driven, checks local-header match + CRC-32, and refuses overlaps and trailing data", () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-zip-cd-"));
    try {
      // 1. Corrupt CRC-32 fails.
      const badCrc = Buffer.from(wheel({ "a.py": "hello" }));
      badCrc.writeUInt32LE(0xdeadbeef, 14);
      badCrc.writeUInt32LE(0xdeadbeef, badCrc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 16);
      expect(() => extractZip(badCrc, dir)).toThrow(/CRC-32/);

      // 2. Method mismatch between CD and local header fails.
      const badMethod = Buffer.from(wheel({ "a.py": "hello" }));
      badMethod.writeUInt16LE(8, badMethod.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 10);
      expect(() => extractZip(badMethod, dir)).toThrow(/central directory does not match/);

      // 3. Overlapping CD offsets fail.
      const two = Buffer.from(wheel({ "a.py": "hello", "b.py": "world" }));
      const sig = Buffer.from([0x50, 0x4b, 0x01, 0x02]);
      const cd1 = two.indexOf(sig);
      const cd2 = two.indexOf(sig, cd1 + 4);
      // Point second CD entry at first local header too (after patching name/data mismatch check via identical entries).
      const sameTwo = Buffer.from(wheel({ "dup1": "hello", "dup2": "hello" }));
      const s1 = sameTwo.indexOf(sig);
      const s2 = sameTwo.indexOf(sig, s1 + 4);
      sameTwo.writeUInt32LE(0, s2 + 42); // cd2 points to local entry 1; copy local name wouldn't match so check via same bytes:
      sameTwo.write("dup1", s2 + 46);
      // Even simpler: adjust local entry 2 offset back by 1 inside entry 1 span
      const overlap = Buffer.from(wheel({ "a.txt": "hello", "b.txt": "world" }));
      const oc1 = overlap.indexOf(sig);
      const oc2 = overlap.indexOf(sig, oc1 + 4);
      const origOff2 = overlap.readUInt32LE(oc2 + 42);
      // Forge overlapping local header inside entry 1's data? Or verify mismatch check rejects pointer mismatch:
      expect(() => extractZip(sameTwo, dir)).toThrow(/twice|overlapping/);
      void two; void cd2; void origOff2;

      // Clean explicit overlapping entry buffer: CD1=[0..39) ("aa":"12345"), CD2 starts at 30 ("aa":"12345" forged) -> duplicate or overlap!
      // Use distinct names at overlapping offsets: entry 1 compressed claims 20 bytes over entry 2's header.
      const pay1 = Buffer.from("AAAAA");
      const pay2 = Buffer.from("BBBBB");
      const lh1 = Buffer.alloc(30 + 5 + 20); // dataLen claims 20, overlapping lh2 placed at offset 35
      lh1.writeUInt32LE(0x04034b50, 0); lh1.writeUInt16LE(20, 4); lh1.writeUInt32LE(testCrc32(Buffer.alloc(20)), 14);
      lh1.writeUInt32LE(20, 18); lh1.writeUInt32LE(20, 22); lh1.writeUInt16LE(1, 26); lh1.write("a", 30);
      // Put lh2 at offset 40 (inside lh1's [0, 51))
      const lh2 = Buffer.alloc(30 + 1 + 5);
      lh2.writeUInt32LE(0x04034b50, 0); lh2.writeUInt16LE(20, 4); lh2.writeUInt32LE(testCrc32(pay2), 14);
      lh2.writeUInt32LE(5, 18); lh2.writeUInt32LE(5, 22); lh2.writeUInt16LE(1, 26); lh2.write("b", 30); pay2.copy(lh2, 31);
      const area = Buffer.concat([lh1.subarray(0, 40), lh2]); // offset 40 + 36 = 76; lh1 spans [0, 51) overlapping [40, 76)!
      const crcA = testCrc32(area.subarray(31, 51));
      area.writeUInt32LE(crcA, 14);
      const chA = Buffer.alloc(47);
      chA.writeUInt32LE(0x02014b50, 0); chA.writeUInt16LE(20, 4); chA.writeUInt32LE(crcA, 16);
      chA.writeUInt32LE(20, 20); chA.writeUInt32LE(20, 24); chA.writeUInt16LE(1, 28); chA.writeUInt32LE(0, 42); chA.write("a", 46);
      const chB = Buffer.alloc(47);
      chB.writeUInt32LE(0x02014b50, 0); chB.writeUInt16LE(20, 4); chB.writeUInt32LE(testCrc32(pay2), 16);
      chB.writeUInt32LE(5, 20); chB.writeUInt32LE(5, 24); chB.writeUInt16LE(1, 28); chB.writeUInt32LE(40, 42); chB.write("b", 46);
      const cds = Buffer.concat([chA, chB]);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(2, 8); eocd.writeUInt16LE(2, 10);
      eocd.writeUInt32LE(cds.length, 12); eocd.writeUInt32LE(area.length, 16);
      expect(() => extractZip(Buffer.concat([area, cds, eocd]), dir)).toThrow(/overlapping/);
      void pay1;

      // 4. Trailing data after EOCD is refused.
      const trailing = Buffer.concat([wheel({ "a.py": "x" }), Buffer.from("JUNK")]);
      expect(() => extractZip(trailing, dir)).toThrow(/trailing/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
