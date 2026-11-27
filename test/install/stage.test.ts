import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createStagingSession, createStageTool, scanAndStripSymlinks, type SpawnLike } from "../../src/install/stage.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "rho-stage-")); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

function npmTarball(files: Record<string, string | Buffer>, symlinks: string[] = []): Buffer {
  const header = (name: string, size: number, type = "0") => {
    const h = Buffer.alloc(512);
    h.write(name, 0);
    h.write("0000644\0", 100); h.write("0000000\0", 108); h.write("0000000\0", 116);
    h.write(size.toString(8).padStart(11, "0") + "\0", 124);
    h.write("0".repeat(11) + "\0", 136);
    h.write("        ", 148); h.write(type, 156);
    if (type === "2") h.write("/etc/passwd", 157);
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
  for (const sym of symlinks) chunks.push(header(`package/${sym}`, 0, "2"));
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

describe("createStagingSession & createStageTool", () => {
  test("stages local directory skipping .git and symlinks and reports skipped symlinks", async () => {
    const src = join(root, "local-skill");
    mkdirSync(join(src, ".git"), { recursive: true });
    writeFileSync(join(src, ".git", "config"), "ignored");
    writeFileSync(join(src, "SKILL.md"), "---\nname: local-skill\n---\nhello\n");
    symlinkSync("/etc/passwd", join(src, "secret-link"));

    const stagingDir = join(root, "staging");
    const session = createStagingSession({ stagingDir, localRoots: [root] });
    const tool = createStageTool(session);
    const out = await tool.execute("1", { source: src } as never, undefined, undefined, undefined as never) as { content: { text: string }[] };
    const text = out.content.map((c) => c.text).join("\n");
    expect(text).toContain('Staged at "1"');
    expect(text).toContain("Skipped symlinks: 1/secret-link");
    expect(existsSync(join(stagingDir, "1", "SKILL.md"))).toBe(true);
    expect(existsSync(join(stagingDir, "1", ".git"))).toBe(false);
    expect(existsSync(join(stagingDir, "1", "secret-link"))).toBe(false);
    expect(session.skippedSymlinks()).toEqual(["1/secret-link"]);
  });

  test("refuses local sources outside the local roots, including via .. and symlinked parents", async () => {
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    mkdirSync(join(workspace, "skill"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(workspace, "skill", "SKILL.md"), "---\nname: skill\n---\n");
    writeFileSync(join(outside, ".env"), "SECRET=1");
    symlinkSync(outside, join(workspace, "escape"));

    const stage = (localRoots: string[] | undefined, source: string) =>
      createStagingSession({ stagingDir: join(root, "staging"), ...(localRoots ? { localRoots } : {}) }).stage(source);

    await expect(stage(undefined, join(workspace, "skill"))).rejects.toThrow("Local paths cannot be staged here");
    await expect(stage([workspace], join(outside, ".env"))).rejects.toThrow("Local paths must be inside");
    await expect(stage([workspace], join(workspace, "..", "outside", ".env"))).rejects.toThrow("Local paths must be inside");
    await expect(stage([workspace], join(workspace, "escape", ".env"))).rejects.toThrow("Local paths must be inside");
    await expect(stage([workspace], join(workspace, "escape"))).rejects.toThrow("symbolic link");
    await expect(stage([workspace + "-twin"], join(workspace, "skill"))).rejects.toThrow("Local paths must be inside");
    await expect(stage([workspace], "~/.ssh")).rejects.toThrow("Do not stage another source in its place");
    expect(existsSync(join(root, "staging", "1"))).toBe(false);

    const ok = await stage([workspace], join(workspace, "skill"));
    expect(existsSync(join(ok.dir, "SKILL.md"))).toBe(true);
  });

  test("stages git repo (including GitHub web /tree URLs), strips .git and symlinks, enforces commit & subpath", async () => {
    const stagingDir = join(root, "staging");
    const calls: string[][] = [];
    const fakeSpawn: SpawnLike = (cmd) => {
      calls.push(cmd);
      if (cmd[1] === "clone") {
        const dest = cmd.at(-1)!;
        mkdirSync(join(dest, ".git"), { recursive: true });
        mkdirSync(join(dest, "skills", "pdf"), { recursive: true });
        writeFileSync(join(dest, "skills", "pdf", "SKILL.md"), "---\nname: pdf\n---\n");
        symlinkSync("/etc/hosts", join(dest, "skills", "evil-link"));
        return { exited: Promise.resolve(0), stdout: new Response("").body, stderr: new Response("").body, kill() {} };
      }
      return { exited: Promise.resolve(0), stdout: new Response("abc1234\n").body, stderr: new Response("").body, kill() {} };
    };
    const session = createStagingSession({ stagingDir, spawn: fakeSpawn });
    const staged = await session.stage("https://github.com/org/repo/tree/main/skills/pdf");
    expect(calls[0]).toContain("clone");
    expect(calls[0]).toContain("https://github.com/org/repo");
    expect(calls[0]).toContain("--branch");
    expect(calls[0]).toContain("main");
    expect(staged.commit).toBe("abc1234");
    expect(staged.stagedPath).toBe("1/skills/pdf");
    expect(staged.skippedSymlinks).toEqual(["1/skills/evil-link"]);
    expect(existsSync(join(stagingDir, "1", ".git"))).toBe(false);
    expect(existsSync(join(stagingDir, "1", "skills", "evil-link"))).toBe(false);
  });

  test("stages npx package pinned to registry version and skips symlinks in tarball", async () => {
    const stagingDir = join(root, "staging");
    const tarball = npmTarball(
      { "package.json": JSON.stringify({ name: "@org/mcp", bin: "index.js" }), "index.js": "console.log(1)\n" },
      ["bad-link"],
    );
    const session = createStagingSession({
      stagingDir,
      fetch: (async (url: string) => {
        if (url === "https://registry.npmjs.org/@org/mcp/latest") {
          return new Response(JSON.stringify({ version: "2.3.4" }));
        }
        if (url === "https://registry.npmjs.org/@org/mcp/2.3.4") {
          return new Response(JSON.stringify({ dist: { tarball: "https://registry.npmjs.org/t.tgz" } }));
        }
        return new Response(new Uint8Array(tarball));
      }) as unknown as typeof fetch,
    });

    const staged = await session.stage("npx -y @org/mcp");
    expect(staged.pinned?.command).toBe("npx -y @org/mcp@2.3.4");
    expect(session.hasPinnedPackage("npm", "@org/mcp", "2.3.4")).toBe(true);
    expect(staged.skippedSymlinks).toEqual(["1/package/bad-link"]);
    expect(readFileSync(join(stagingDir, "1", "package", "index.js"), "utf8")).toContain("console.log(1)");
  });

  test("stages plain HTTP URLs (no https-only restriction), redirects to archives, and trailing slashes", async () => {
    const stagingDir = join(root, "staging");
    const tarball = npmTarball({ "SKILL.md": "---\nname: redir\n---\nhi\n" });
    const session = createStagingSession({
      stagingDir,
      fetch: (async (url: string) => {
        if (url === "https://example.com/latest") {
          return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/pkg.tar.gz" } });
        }
        if (url === "https://cdn.example.com/pkg.tar.gz") return new Response(new Uint8Array(tarball));
        return new Response("---\nname: web\n---\nhi\n");
      }) as unknown as typeof fetch,
    });
    const staged = await session.stage("http://example.internal/skills/SKILL.md");
    expect(readFileSync(join(staged.dir, "SKILL.md"), "utf8")).toContain("name: web");

    const fromSlash = await session.stage("https://example.com/skills/foo/");
    expect(readFileSync(join(fromSlash.dir, "SKILL.md"), "utf8")).toContain("name: web");

    const fromDot = await session.stage("https://example.com/.");
    expect(readFileSync(join(fromDot.dir, "SKILL.md"), "utf8")).toContain("name: web");

    const fromRedir = await session.stage("https://example.com/latest");
    expect(readFileSync(join(fromRedir.dir, "package", "SKILL.md"), "utf8")).toContain("name: redir");
  });

  test("rejects git option injection and inserts -- before clone target", async () => {
    const stagingDir = join(root, "staging");
    const calls: string[][] = [];
    const session = createStagingSession({
      stagingDir,
      spawn: ((cmd: string[]) => {
        calls.push(cmd);
        if (cmd[1] === "clone") {
          const dest = cmd.at(-1)!;
          mkdirSync(join(dest, "skill"), { recursive: true });
          writeFileSync(join(dest, "skill", "SKILL.md"), "---\nname: skill\n---\n");
        }
        return { exited: Promise.resolve(0), stdout: new Response("abc\n").body, stderr: new Response("").body, kill() {} };
      }) as SpawnLike,
    });
    await expect(session.stage("--upload-pack=id .git")).rejects.toThrow();
    await session.stage("https://github.com/org/repo/tree/main/skill");
    const clone = calls[0]!;
    expect(clone).toContain("--");
    expect(clone.indexOf("--")).toBeLessThan(clone.indexOf("https://github.com/org/repo"));
  });

  test("scanAndStripSymlinks removes links and enforces byte limits", () => {
    const dir = join(root, "scan");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.txt"), "hello");
    symlinkSync("/etc/passwd", join(dir, "link"));
    expect(scanAndStripSymlinks(dir, 100)).toEqual({ files: 1, bytes: 5, skippedSymlinks: ["link"] });
    expect(() => scanAndStripSymlinks(dir, 3)).toThrow(/larger than 50 MiB/);
  });
});
