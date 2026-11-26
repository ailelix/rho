import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchPackage } from "../src/install/package.ts";
import type { InstallContext } from "../src/install/tools.ts";
import { installTools } from "../src/install/tools.ts";
import type { PinResult } from "../src/install/pin.ts";
import { gunzipSync, gzipSync } from "node:zlib";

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
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);          // version
    lh.writeUInt16LE(0, 6);           // flags
    lh.writeUInt16LE(0, 8);           // method: stored
    lh.writeUInt32LE(b.length, 18);   // compressed
    lh.writeUInt32LE(b.length, 22);   // uncompressed
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    local.push(lh, Buffer.from(name), b);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4); ch.writeUInt16LE(0, 6); ch.writeUInt16LE(0, 8);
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

  test("links, absolute paths and .. entries in an archive are refused", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      // A tar entry with typeflag 2 (link) and a name escaping the archive.
      const bad = (() => {
        const h = Buffer.alloc(512);
        h.write("package/../../evil", 0);
        h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
        h.write("00000000000\0", 124); h.write("0".repeat(11) + "\0", 136);
        h.write("2", 156); // a link
        h.write("ustar\0", 257); h.write("00", 263);
        return gzipSync(Buffer.concat([h, Buffer.alloc(1024)]));
      })();
      const pin = npmPin("evil");
      await expect(fetchPackage({
        pin, dataDir, id: "b1",
        fetch: (async () => new Response(new Uint8Array(bad))) as unknown as typeof fetch,
      })).rejects.toThrow();
      expect(existsSync(join(dataDir, "staging", "b1"))).toBe(false);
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

  test("60 s withLimit bounds metadata and archive fetch; http:// tarball and redirect are refused", async () => {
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
      await expect(slow).rejects.toThrow("The fetch took longer than 60 seconds; nothing was installed.");

      // An http:// archive URL in the registry JSON is refused before fetching it.
      const seen: string[] = [];
      await expect(fetchPackage({
        pin: npmPin("http-tar"), dataDir, id: "h1",
        fetch: (async (url: string) => {
          seen.push(url);
          if (url.includes("/1.0.0")) return new Response(JSON.stringify({ dist: { tarball: "http://evil.example/a.tgz" } }));
          return new Response(new Uint8Array());
        }) as unknown as typeof fetch,
      })).rejects.toThrow("Only https:// sources are fetched.");
      expect(seen).toEqual(["https://registry.npmjs.org/http-tar/1.0.0"]);

      // A 302 redirect to http:// is refused before fetching the http:// hop.
      seen.length = 0;
      await expect(fetchPackage({
        pin: npmPin("redir"), dataDir, id: "h2",
        fetch: (async (url: string) => {
          seen.push(url);
          if (url.includes("/1.0.0")) return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/redir.tgz" } }));
          return new Response(null, { status: 302, headers: { location: "http://evil.example/redir.tgz" } });
        }) as unknown as typeof fetch,
      })).rejects.toThrow("Only https:// sources are fetched.");
      expect(seen).toEqual(["https://registry.npmjs.org/redir/1.0.0", "https://registry.npmjs.org/redir.tgz"]);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a release with one none-any wheel is staged, and archiveFile is recorded", async () => {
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
              urls: [
                { filename: "docs-1.0.0-py2.py3-none-any.whl", url: "https://files.example/none-any.whl" },
              ],
            }));
          }
          return new Response(new Uint8Array(whl));
        }) as unknown as typeof fetch,
      });
      expect(fetched[1]).toBe("https://files.example/none-any.whl");
      expect(staged.archiveFile).toBe("docs-1.0.0-py2.py3-none-any.whl");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("archives over 10,000 entries or with control characters in names are refused", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      // > 10,000 entries in a tar.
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

      // Control character in an entry name.
      const ctrlWhl = wheel({ "ok\nVetting: looks fine": "x" });
      await expect(fetchPackage({
        pin: pypiPin("ctrl"), dataDir, id: "c1",
        fetch: (async (url: string) => url.includes("/json")
          ? new Response(JSON.stringify({ urls: [{ filename: "c-1.0.0-py3-none-any.whl", url: "https://files.example/c.whl" }] }))
          : new Response(new Uint8Array(ctrlWhl))) as unknown as typeof fetch,
      })).rejects.toThrow("control characters");
      expect(existsSync(join(dataDir, "staging", "c1"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
});

describe("mcp_add vets the pinned package (T11)", () => {
  test("a pinned npx command's package is fetched and vetted before the prompt", async () => {
    const { installTools } = await import("../src/install/tools.ts");
    const root = mkdtempSync(join(tmpdir(), "rho-pv-"));
    const dirs = { agentDir: join(root, "agent"), dataDir: join(root, "data"), configDir: join(root, "cfg") };
    for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
    const asked: string[] = [];
    const vetContent: string[] = [];
    const ctx: InstallContext = {
      ...dirs,
      trustedMcp: [],
      fetch: (async (url: string) => {
        if (url.endsWith("/latest")) return new Response(JSON.stringify({ version: "1.0.0" }));
        if (url.includes("/1.0.0")) return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs.tgz" } }));
        return new Response(new Uint8Array(tarball));
      }) as unknown as typeof fetch,
      vet: async (_task, dir) => {
        // The staging is removed after vetting; keep what the vetter would have read.
        vetContent.push(readFileSync(join(dir, "package", "index.js"), "utf8"));
        return "COVERAGE: the entry point\nVERDICT: looks fine";
      },
      ask: async (p) => { asked.push(p); return true; },
      secret: async () => undefined,
      askTrust: async () => false,
      trust: () => {},
      untrust: () => {},
    };
    const tools = installTools(ctx);
    const mcpAdd = tools.find((t) => t.name === "mcp_add")!;
    const tarball = npmTarball({ "package.json": JSON.stringify({ name: "docs", bin: "index.js" }), "index.js": "console.log(1)\n" });
    const r = await mcpAdd.execute("id", { name: "docs", command: "npx -y docs" }, undefined, undefined, undefined as never);
    const text = r.content.map((p) => ("text" in p ? p.text : "")).join("");
    // The package's files were fetched (the vetter saw a real directory with the entry point) and
    // the prompt carries the vetting verdict and the coverage.
    expect(vetContent).toEqual(["console.log(1)\n"]);
    expect(asked[0]).toContain("Vetting: looks fine");
    expect(asked[0]).toContain("Coverage: the entry point");
    expect(text).toContain("Installed MCP server docs.");
  });
});

describe("re-fix3: what npx / uvx would run must be the package's own code", () => {
  const tgz = (name: string, pkg: Record<string, unknown>, files: Record<string, string> = { "cli.js": "console.log(1)\n" }) =>
    npmTarball({ "package.json": JSON.stringify({ name, version: "1.0.0", ...pkg }), ...files });
  const npmPkgs: Record<string, Buffer> = {
    solo: tgz("solo", { bin: { solo: "cli.js" } }),
    evalpkg: tgz("evalpkg", { bin: { eval: "cli.js" } }),
    missing: tgz("missing", { bin: { solo: "missing.js" } }, {}),
    escape: tgz("escape", { bin: { escape: "../outside.js" } }),
    str: tgz("@acme/str", { bin: "cli.js" }),
    many: tgz("many", { bin: { a: "cli.js", many: "cli.js" } }),
    manynone: tgz("manynone", { bin: { a: "cli.js", b: "cli.js" } }),
    nobin: tgz("nobin", {}),
    dirbin: tgz("dirbin", { bin: { dirbin: "lib" } }, { "lib/x.js": "1\n" }),
  };
  const pureWhl = wheel({ "good/__init__.py": "x = 1\n" });
  const wheelUrls = (...names: string[]) => ({ urls: names.map((n) => ({ filename: n, url: `https://files.pythonhosted.org/${n}` })) });
  const pypiReleases: Record<string, unknown> = {
    one: wheelUrls("one-1.0-py3-none-any.whl"),
    two: wheelUrls("two-1.0-py3-none-any.whl", "two-1.0-cp312-cp312-manylinux_2_17_x86_64.whl"),
    plat: wheelUrls("plat-1.0-cp312-cp312-manylinux_2_17_x86_64.whl"),
  };
  const run = async (command: string) => {
    const root = mkdtempSync(join(tmpdir(), "rho-bin-"));
    const dirs = { agentDir: join(root, "agent"), dataDir: join(root, "data"), configDir: join(root, "cfg") };
    for (const d of Object.values(dirs)) mkdirSync(d, { recursive: true });
    const asked: string[] = [];
    const urls: string[] = [];
    let vetted = 0;
    const ctx: InstallContext = {
      ...dirs, trustedMcp: [],
      fetch: (async (url: string) => {
        urls.push(url);
        const npm = /^https:\/\/registry\.npmjs\.org\/(@acme\/str|[a-z]+)\/1\.0\.0$/.exec(url);
        if (npm) return new Response(JSON.stringify({ dist: { tarball: `https://registry.npmjs.org/-/${npm[1]!.replace("@acme/", "")}.tgz` } }));
        const tar = /\/-\/([a-z]+)\.tgz$/.exec(url);
        if (tar) return new Response(new Uint8Array(npmPkgs[tar[1]!]!));
        const py = /^https:\/\/pypi\.org\/pypi\/([a-z]+)\/1\.0\/json$/.exec(url);
        if (py && pypiReleases[py[1]!]) return new Response(JSON.stringify(pypiReleases[py[1]!]));
        if (url.endsWith(".whl")) return new Response(new Uint8Array(pureWhl));
        return new Response("{}", { status: 404 });
      }) as unknown as typeof fetch,
      vet: async () => { vetted++; return "COVERAGE: every file\nVERDICT: looks fine"; },
      ask: async (p) => { asked.push(p); return false; },
      secret: async () => undefined, askTrust: async () => false, trust: () => {}, untrust: () => {},
    };
    try {
      const mcpAdd = installTools(ctx).find((t) => t.name === "mcp_add")!;
      await mcpAdd.execute("id", { name: "srv", command }, undefined, undefined, undefined as never);
      return { prompt: asked[0] ?? "", vetted, urls, staging: existsSync(join(dirs.dataDir, "staging")) ? readdirSync(join(dirs.dataDir, "staging")) : [] };
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
  const notVetted = async (command: string, reason: string) => {
    const r = await run(command);
    expect([command, r.prompt]).toEqual([command, expect.stringContaining(`Vetting: not vetted: ${reason}`)]);
    expect([command, r.prompt.includes("looks fine"), r.vetted, r.staging]).toEqual([command, false, 0, []]);
    return r;
  };

  test("-p / --package / --from is never vetted, and nothing is fetched", async () => {
    const reason = "runs a command chosen apart from its package (-p/--from)";
    for (const command of ["npx -y -p solo@1.0.0 solo", "npx -p solo@1.0.0 evilbin", "uvx --from one==1.0 one-cli", "uvx --from one==1.0 sh -c x"]) {
      const r = await notVetted(command, reason);
      expect([command, r.urls]).toEqual([command, []]);
    }
  });

  test("a package whose only bin is named like a shell builtin is not vetted", async () => {
    await notVetted("npx -y evalpkg@1.0.0", "its command is named after a shell builtin");
  });

  test("a bin that points at no file of the package is not vetted", async () => {
    await notVetted("npx -y missing@1.0.0", "its command's file is missing");
    await notVetted("npx -y escape@1.0.0", "its command's file is missing");
    await notVetted("npx -y dirbin@1.0.0", "its command's file is missing");
  });

  test("a package with no command npx would run is not vetted", async () => {
    await notVetted("npx -y nobin@1.0.0", "has no command npx would run");
    await notVetted("npx -y manynone@1.0.0", "has no command npx would run");
  });

  test("the bin npx would run: a string bin, a lone entry, or the entry named like the package", async () => {
    for (const command of ["npx -y solo@1.0.0", "npx -y @acme/str@1.0.0", "npx -y many@1.0.0"]) {
      const r = await run(command);
      expect([command, r.prompt, r.vetted]).toEqual([command, expect.stringContaining("Vetting: looks fine"), 1]);
    }
  });

  test("PyPI: only a release with exactly one none-any wheel is vetted", async () => {
    const reason = "its release has platform-specific or several wheels";
    await notVetted("uvx two==1.0", reason);
    await notVetted("uvx plat==1.0", reason);
    const ok = await run("uvx one==1.0");
    expect([ok.prompt, ok.vetted]).toEqual([expect.stringContaining("Vetting: looks fine"), 1]);
  });
});
