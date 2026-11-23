import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchPackage } from "../src/install/package.ts";
import type { InstallContext } from "../src/install/tools.ts";
import { installTools } from "../src/install/tools.ts";
import type { PinResult } from "../src/install/pin.ts";
import { gzipSync } from "node:zlib";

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

  test("an archive over 50 MiB is refused", async () => {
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
