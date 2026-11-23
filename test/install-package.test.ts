import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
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

describe("fetchPackage", () => {
  test("an npm tarball is staged as plain files", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const tarball = npmTarball({ "index.js": "console.log(1)\n", "lib/x.py": "print(1)\n" });
      const pin: PinResult = { command: "npx -y docs@1.0.0", pinned: true, note: "pinned to docs@1.0.0 (npm latest)" };
      const staged = await fetchPackage({
        pin, dataDir, id: "n1",
        fetch: (async (url: string) => {
          if (url === "https://registry.npmjs.org/docs/1.0.0") return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/docs/-/docs-1.0.0.tgz" } }));
          return new Response(new Uint8Array(tarball));
        }) as unknown as typeof fetch,
      });
      expect(staged.dir.startsWith(join(dataDir, "staging"))).toBe(true);
      expect(readFileSync(join(staged.dir, "package", "index.js"), "utf8")).toContain("console.log");
      expect(readFileSync(join(staged.dir, "package", "lib", "x.py"), "utf8")).toContain("print");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a wheel is staged as plain files", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const whl = wheel({ "docs/__init__.py": "x = 1\n", "docs/server.py": "print(2)\n" });
      const pin: PinResult = { command: "uvx docs==1.0.0", pinned: true, note: "pinned to docs==1.0.0 (PyPI latest)" };
      const staged = await fetchPackage({
        pin, dataDir, id: "w1",
        fetch: (async (url: string) => {
          if (url === "https://pypi.org/pypi/docs/1.0.0/json") return new Response(JSON.stringify({ urls: [{ filename: "docs-1.0.0-py3-none-any.whl", url: "https://files.example/whl" }] }));
          return new Response(new Uint8Array(whl));
        }) as unknown as typeof fetch,
      });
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
      const pin: PinResult = { command: "npx -y evil@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "npx -y big@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "npx -y bomb@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "npx -y stream@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "npx -y zero@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "npx -y p@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "npx -y j@1.0.0", pinned: true, note: "" };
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
      const pin: PinResult = { command: "uvx docs==1.0.0", pinned: true, note: "" };
      await expect(fetchPackage({
        pin, dataDir, id: "b6",
        fetch: (async (url: string) =>
          url.includes("/json") ? new Response(JSON.stringify({ urls: [{ filename: "d.whl", url: "https://files.example/d.whl" }] })) : new Response(new Uint8Array(bad))) as unknown as typeof fetch,
      })).rejects.toThrow(/central directory does not match/);
      expect(existsSync(join(dataDir, "staging", "b6"))).toBe(false);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("a zip using a data descriptor is refused, not read as empty", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-pkg-"));
    try {
      const bad = Buffer.from(wheel({ "docs/a.py": "x = 1\n" }));
      bad.writeUInt16LE(0x8, 6); // the local header's general-purpose flags
      const pin: PinResult = { command: "uvx docs==1.0.0", pinned: true, note: "" };
      await expect(fetchPackage({
        pin, dataDir, id: "b7",
        fetch: (async (url: string) =>
          url.includes("/json") ? new Response(JSON.stringify({ urls: [{ filename: "d.whl", url: "https://files.example/d.whl" }] })) : new Response(new Uint8Array(bad))) as unknown as typeof fetch,
      })).rejects.toThrow(/data descriptor/);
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
    const tarball = npmTarball({ "index.js": "console.log(1)\n" });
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
