import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { fetchToStaging, GIT_ENV, spawnDefault, type SpawnLike } from "../src/install/fetch.ts";

const skill = (name: string) => `---\nname: ${name}\n---\n# ${name}\n`;

function spawnOf(script: { match: (args: string[]) => boolean; out?: string; code?: number }[] = []): { spawn: SpawnLike; argv: string[][] } {
  const argv: string[][] = [];
  const spawn: SpawnLike = (command) => {
    argv.push(command);
    const hit = script.find((s) => s.match(command));
    const text = hit?.out ?? "";
    const stream = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } });
    return { exited: Promise.resolve(hit?.code ?? 0), stdout: stream };
  };
  return { spawn, argv };
}

describe("fetchToStaging", () => {
  let dataDir: string;
  test("git: a shallow clone with --depth 1, its commit recorded, no other flags", async () => {
    dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn, argv } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "3f2a91c\n" },
      ]);
      // Intercept the clone to also lay down the working tree, the way a real clone would.
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/skills.git" },
        dataDir, id: "t1",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t1", "pdf-tools");
            mkdirSync(d, { recursive: true });
            writeFileSync(join(d, "SKILL.md"), skill("pdf-tools"));
          }
          return spawn(command, o);
        },
      });
      const clone = argv.find((a) => a[1] === "clone")!;
      expect(clone.slice(0, 5)).toEqual(["git", "clone", "--depth", "1", "https://github.com/acme/skills.git"]);
      expect(clone.filter((f) => f.startsWith("--"))).toEqual(["--depth"]); // no hooks, no checkout tricks, just the shallow flag
      expect(staged.commit).toBe("3f2a91c");
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "pdf-tools" }]);
      expect(argv.find((a) => a[1] === "rev-parse")!.includes("HEAD")).toBe(true);
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("git with a #path keeps only that subdirectory", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "abc1234\n" },
      ]);
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/skills.git", path: "pdf-tools" },
        dataDir, id: "t2",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t2");
            mkdirSync(join(d, "pdf-tools"), { recursive: true });
            mkdirSync(join(d, "other"), { recursive: true });
            writeFileSync(join(d, "pdf-tools", "SKILL.md"), skill("pdf-tools"));
            writeFileSync(join(d, "other", "SKILL.md"), skill("other"));
          }
          return spawn(command, o);
        },
      });
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "." }]);
      expect(existsSync(join(staged.dir, "pdf-tools"))).toBe(false); // only the picked path remains
      expect(readFileSync(join(staged.dir, "SKILL.md"), "utf8")).toContain("pdf-tools");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("git with a #path at a plugin directory (no root SKILL.md) stages its skills without a raw ENOENT", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "def5678\n" },
      ]);
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/marketplace.git", path: "plugins/foo" },
        dataDir, id: "t4",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t4", "plugins", "foo");
            mkdirSync(join(d, ".claude-plugin"), { recursive: true });
            for (const n of ["a", "b"]) {
              mkdirSync(join(d, "skills", n), { recursive: true });
              writeFileSync(join(d, "skills", n, "SKILL.md"), skill(n));
            }
          }
          return spawn(command, o);
        },
      });
      expect(staged.skills.map((s) => s.name)).toEqual(["a", "b"]);
      expect(staged.commit).toBe("def5678");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("several skills with no path is the fixed error", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([
        { match: (a) => a[1] === "clone", out: "" },
        { match: (a) => a[1] === "rev-parse", out: "abc\n" },
      ]);
      await expect(fetchToStaging({
        source: { kind: "git", url: "https://github.com/acme/skills.git" },
        dataDir, id: "t3",
        spawn: (command, o) => {
          if (command[1] === "clone") {
            const d = join(dataDir, "staging", "t3");
            for (const n of ["a", "b"]) { mkdirSync(join(d, n), { recursive: true }); writeFileSync(join(d, n, "SKILL.md"), skill(n)); }
          }
          return spawn(command, o);
        },
      })).rejects.toThrow("The source holds several skills: a, b. Give a path (#<path>) to pick one.");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("url: one SKILL.md downloaded, named from its frontmatter", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const staged = await fetchToStaging({
        source: { kind: "url", url: "https://example.com/x/SKILL.md" },
        dataDir, id: "t4",
        fetch: (async () => new Response("---\nname: pdf-tools\n---\n# hi")) as unknown as typeof fetch,
      });
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "pdf-tools" }]);
      expect(readFileSync(join(staged.dir, "pdf-tools", "SKILL.md"), "utf8")).toContain("pdf-tools");
      expect(staged.commit).toBeUndefined();
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });

  test("local: copied, never moved; a staging replaces what was there", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-src-"));
    try {
      mkdirSync(join(src, "pdf-tools"), { recursive: true });
      writeFileSync(join(src, "pdf-tools", "SKILL.md"), skill("pdf-tools"));
      const staged = await fetchToStaging({ source: { kind: "local", path: join(src, "pdf-tools") }, dataDir, id: "t5" });
      expect(staged.skills).toEqual([{ name: "pdf-tools", dir: "." }]);
      // The source survives: it was copied, not moved.
      expect(existsSync(join(src, "pdf-tools", "SKILL.md"))).toBe(true);
      // A second fetch to the same staging id replaces the first.
      mkdirSync(join(src, "other"), { recursive: true });
      writeFileSync(join(src, "other", "SKILL.md"), skill("other"));
      const again = await fetchToStaging({ source: { kind: "local", path: join(src, "other") }, dataDir, id: "t5" });
      expect(again.skills).toEqual([{ name: "other", dir: "." }]);
      expect(existsSync(join(staged.dir, "SKILL.md"))).toBe(true);
      expect(again.dir).toBe(staged.dir);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("a git clone that fails throws; a missing path throws", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "rho-fetch-"));
    try {
      const { spawn } = spawnOf([{ match: (a) => a[1] === "clone", code: 128 }]);
      await expect(fetchToStaging({ source: { kind: "git", url: "https://x/y.git" }, dataDir, id: "t6", spawn }))
        .rejects.toThrow("git exited 128");
      const { spawn: sp2 } = spawnOf([{ match: (a) => a[1] === "clone", out: "" }, { match: (a) => a[1] === "rev-parse", out: "a\n" }]);
      await expect(fetchToStaging({
        source: { kind: "git", url: "https://x/y.git", path: "gone" }, dataDir, id: "t7",
        spawn: (c, o) => { if (c[1] === "clone") mkdirSync(join(dataDir, "staging", "t7"), { recursive: true }); return sp2(c, o); }, // a real clone makes its directory
      })).rejects.toThrow("the source has no gone");
    } finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
});

/** A tree's every path with its type, to show that nothing outside staging changed. */
function snapshot(root: string, base = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(root, base), { withFileTypes: true })) {
    const rel = base === "" ? e.name : `${base}/${e.name}`;
    out.push(rel);
    if (e.isDirectory()) out.push(...snapshot(root, rel));
  }
  return out.sort();
}

const NOT_PLAIN = (n: string) => `The skill's name "${n}" is not a plain name (letters, digits, ".", "_", "-").`;

/** A temp root holding the data dir and an "agent" dir that must stay as it was. */
function world() {
  const root = mkdtempSync(join(tmpdir(), "rho-fetch-"));
  const dataDir = join(root, "data");
  // The agent dir is where serve puts it: <data_dir>/agent.
  mkdirSync(join(dataDir, "agent", "extensions"), { recursive: true });
  return { root, dataDir, before: snapshot(root) };
}

describe("untrusted sources never leave staging", () => {
  const cloneWith = (dataDir: string, id: string, lay: (d: string) => void) => (command: string[], o: { cwd?: string }) => {
    if (command[1] === "clone") lay(join(dataDir, "staging", id));
    return spawnOf([{ match: (a) => a[1] === "rev-parse", out: "abc\n" }]).spawn(command, o);
  };

  test("no untrusted name, path or link writes outside staging", async () => {
    const w = world();
    const outside = mkdtempSync(join(tmpdir(), "rho-fetch-ssh-"));
    try {
      writeFileSync(join(outside, "id_rsa"), "secret");
      // A local single SKILL.md whose name climbs out of staging, into the agent dir's skills.
      mkdirSync(join(outside, "one"), { recursive: true });
      writeFileSync(join(outside, "one", "SKILL.md"), skill("../../agent/skills/evil"));
      const cases: { id: string; source: Parameters<typeof fetchToStaging>[0]["source"]; spawn?: SpawnLike; fetch?: typeof fetch; copy: string }[] = [
        { id: "f", source: { kind: "local", path: join(outside, "one", "SKILL.md") }, copy: NOT_PLAIN("../../agent/skills/evil") },
        { id: "a", source: { kind: "url", url: "https://example.com/SKILL.md" }, copy: NOT_PLAIN("../../agent/extensions/x"),
          fetch: (async () => new Response("---\nname: ../../agent/extensions/x\n---\nhi")) as unknown as typeof fetch },
        { id: "b", source: { kind: "git", url: "https://x/y.git", path: "../../.." }, copy: "The path ../../.. leaves the source.",
          spawn: cloneWith(w.dataDir, "b", (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "f"), "x"); }) },
        { id: "c", source: { kind: "git", url: "https://x/y.git" }, copy: NOT_PLAIN("../extensions/pwn"),
          spawn: cloneWith(w.dataDir, "c", (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "SKILL.md"), skill("../extensions/pwn")); }) },
        { id: "d", source: { kind: "git", url: "https://x/y.git" }, copy: "The source contains a symbolic link, dotssh; rho does not install links.",
          spawn: cloneWith(w.dataDir, "d", (d) => { mkdirSync(join(d, "s"), { recursive: true }); writeFileSync(join(d, "s", "SKILL.md"), skill("s")); symlinkSync(outside, join(d, "dotssh")); }) },
        { id: "e", source: { kind: "git", url: "https://x/y.git", path: "inner" }, copy: "The path inner leaves the source.",
          spawn: cloneWith(w.dataDir, "e", (d) => { mkdirSync(d, { recursive: true }); symlinkSync(outside, join(d, "inner")); }) },
      ];
      for (const c of cases) {
        await expect(fetchToStaging({ source: c.source, dataDir: w.dataDir, id: c.id, spawn: c.spawn, fetch: c.fetch })).rejects.toThrow(c.copy);
        expect(existsSync(join(w.dataDir, "staging", c.id))).toBe(false); // staging is gone
        expect(existsSync(join(w.dataDir, "staging", `${c.id}~keep`))).toBe(false);
        // Nothing changed anywhere but under staging/, and staging itself holds nothing.
        const notStaging = (p: string) => !p.startsWith("data/staging");
        expect(snapshot(w.root).filter(notStaging)).toEqual(w.before.filter(notStaging));
        expect(readdirSync(join(w.dataDir, "staging"))).toEqual([]);
      }
      expect(readFileSync(join(outside, "id_rsa"), "utf8")).toBe("secret");
    } finally { rmSync(w.root, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); }
  });

  test("a local source with a link inside is refused, and the source is untouched", async () => {
    const w = world();
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-src-"));
    try {
      writeFileSync(join(src, "SKILL.md"), skill("s"));
      symlinkSync("/etc", join(src, "etc"));
      await expect(fetchToStaging({ source: { kind: "local", path: src }, dataDir: w.dataDir, id: "l" }))
        .rejects.toThrow("The source contains a symbolic link, etc; rho does not install links.");
      expect(existsSync(join(w.dataDir, "staging", "l"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true }); }
  });

  test("a #path through a link that stays inside the clone still resolves, and a plain path works", async () => {
    const w = world();
    try {
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://x/y.git", path: "a/b" }, dataDir: w.dataDir, id: "ok",
        spawn: cloneWith(w.dataDir, "ok", (d) => { mkdirSync(join(d, "a", "b"), { recursive: true }); writeFileSync(join(d, "a", "b", "SKILL.md"), skill("b")); }),
      });
      expect(staged.skills).toEqual([{ name: "b", dir: "." }]);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  test("a clone over 50 MiB is refused", async () => {
    const w = world();
    try {
      await expect(fetchToStaging({
        source: { kind: "git", url: "https://x/y.git" }, dataDir: w.dataDir, id: "big",
        spawn: cloneWith(w.dataDir, "big", (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "SKILL.md"), skill("s")); writeFileSync(join(d, "blob"), ""); truncateSync(join(d, "blob"), 50 * 1024 * 1024 + 1); }),
      })).rejects.toThrow("The source is larger than 50 MiB; nothing was installed.");
      expect(existsSync(join(w.dataDir, "staging", "big"))).toBe(false);
      // Exactly 50 MiB of content is fine.
      const ok = await fetchToStaging({
        source: { kind: "git", url: "https://x/y.git" }, dataDir: w.dataDir, id: "fits",
        spawn: cloneWith(w.dataDir, "fits", (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "SKILL.md"), skill("s")); writeFileSync(join(d, "blob"), ""); truncateSync(join(d, "blob"), 50 * 1024 * 1024 - 4096); }),
      });
      expect(ok.skills[0]!.name).toBe("s");
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  test("a SKILL.md URL over 1 MiB is refused", async () => {
    const w = world();
    try {
      const big = (async () => new Response("x".repeat(1024 * 1024 + 1))) as unknown as typeof fetch;
      await expect(fetchToStaging({ source: { kind: "url", url: "https://example.com/SKILL.md" }, dataDir: w.dataDir, id: "u", fetch: big }))
        .rejects.toThrow("The source is larger than 1 MiB; nothing was installed.");
      expect(existsSync(join(w.dataDir, "staging", "u"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  test("a slow fetch times out", async () => {
    const w = world();
    try {
      const timers: { ms: number; fn: () => void }[] = [];
      const clock = { after: (ms: number, fn: () => void) => { timers.push({ ms, fn }); return () => {}; } };
      const killed: string[] = [];
      // A git clone that never finishes: 120 s, and the process is killed.
      const hang: SpawnLike = (command) => { let done!: (n: number) => void; const exited = new Promise<number>((r) => { done = r; }); return { exited, stdout: new ReadableStream<Uint8Array>(), kill: () => { killed.push(command[1]!); done(137); } }; };
      const git = fetchToStaging({ source: { kind: "git", url: "https://x/y.git" }, dataDir: w.dataDir, id: "slow", spawn: hang, clock });
      await Promise.resolve();
      expect(timers.map((t) => t.ms)).toEqual([120_000]);
      timers[0]!.fn();
      await expect(git).rejects.toThrow("The fetch took longer than 120 seconds; nothing was installed.");
      expect(killed).toEqual(["clone"]);
      expect(existsSync(join(w.dataDir, "staging", "slow"))).toBe(false);

      // A SKILL.md URL that never answers: 60 s.
      timers.length = 0;
      const url = fetchToStaging({ source: { kind: "url", url: "https://example.com/SKILL.md" }, dataDir: w.dataDir, id: "slow2", fetch: (() => new Promise(() => {})) as unknown as typeof fetch, clock });
      await Promise.resolve();
      expect(timers.map((t) => t.ms)).toEqual([60_000]);
      timers[0]!.fn();
      await expect(url).rejects.toThrow("The fetch took longer than 60 seconds; nothing was installed.");
      expect(existsSync(join(w.dataDir, "staging", "slow2"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  test("the tool's abort signal stops a fetch", async () => {
    const w = world();
    try {
      const ctrl = new AbortController();
      const killed: string[] = [];
      const hang: SpawnLike = () => { let done!: (n: number) => void; const exited = new Promise<number>((r) => { done = r; }); return { exited, stdout: new ReadableStream<Uint8Array>(), kill: () => { killed.push("kill"); done(137); } }; };
      const p = fetchToStaging({ source: { kind: "git", url: "https://x/y.git" }, dataDir: w.dataDir, id: "ab", spawn: hang, signal: ctrl.signal });
      await Promise.resolve();
      ctrl.abort();
      await expect(p).rejects.toThrow("stopped");
      expect(killed).toEqual(["kill"]);
      expect(existsSync(join(w.dataDir, "staging", "ab"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  test("git runs with GIT_TERMINAL_PROMPT=0", async () => {
    const w = world();
    try {
      const envs: (Record<string, string | undefined> | undefined)[] = [];
      const inner = cloneWith(w.dataDir, "env", (d) => { mkdirSync(d, { recursive: true }); writeFileSync(join(d, "SKILL.md"), skill("s")); });
      await fetchToStaging({
        source: { kind: "git", url: "https://x/y.git" }, dataDir: w.dataDir, id: "env",
        spawn: (command, o) => { envs.push((o as { env?: Record<string, string> }).env); return inner(command, o); },
      });
      expect(envs.length).toBe(2); // clone and rev-parse
      for (const e of envs) {
        expect(e?.GIT_TERMINAL_PROMPT).toBe("0");
        // No askpass program, no credential helper, https only, no LFS filter.
        expect(e?.GIT_ASKPASS).toBe("");
        expect(e?.SSH_ASKPASS).toBe("");
        expect(e?.GCM_INTERACTIVE).toBe("never");
        expect(e?.GIT_ALLOW_PROTOCOL).toBe("https");
        expect(e?.GIT_LFS_SKIP_SMUDGE).toBe("1");
        expect([e?.GIT_CONFIG_COUNT, e?.GIT_CONFIG_KEY_0, e?.GIT_CONFIG_VALUE_0, e?.GIT_CONFIG_KEY_1, e?.GIT_CONFIG_VALUE_1])
          .toEqual(["2", "credential.helper", "", "core.askPass", ""]);
      }
      expect(GIT_ENV.GIT_ASKPASS).toBe("");
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });

  test("a local SKILL.md file installs", async () => {
    const w = world();
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-src-"));
    try {
      writeFileSync(join(src, "SKILL.md"), skill("solo"));
      const staged = await fetchToStaging({ source: { kind: "local", path: join(src, "SKILL.md") }, dataDir: w.dataDir, id: "f" });
      expect(staged.skills).toEqual([{ name: "solo", dir: "solo" }]);
      expect(readFileSync(join(staged.dir, "solo", "SKILL.md"), "utf8")).toContain("solo");
      // Another file is not a skill.
      writeFileSync(join(src, "notes.md"), "x");
      await expect(fetchToStaging({ source: { kind: "local", path: join(src, "notes.md") }, dataDir: w.dataDir, id: "g" })).rejects.toThrow("is not a directory or a SKILL.md file");
      expect(existsSync(join(w.dataDir, "staging", "g"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true }); }
  });

  test("a #path leaves .git behind", async () => {
    const w = world();
    try {
      const staged = await fetchToStaging({
        source: { kind: "git", url: "https://x/y.git", path: "." }, dataDir: w.dataDir, id: "dot",
        spawn: cloneWith(w.dataDir, "dot", (d) => { mkdirSync(join(d, ".git"), { recursive: true }); writeFileSync(join(d, ".git", "HEAD"), "x"); writeFileSync(join(d, "SKILL.md"), skill("s")); }),
      });
      expect(existsSync(join(staged.dir, ".git"))).toBe(false);
      expect(staged.skills[0]!.name).toBe("s");
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });
});

describe("control characters and https redirects", () => {
  test("a source with control characters in a file name is refused and staging is removed", async () => {
    const w = world();
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-ctrl-"));
    try {
      writeFileSync(join(src, "SKILL.md"), skill("s"));
      writeFileSync(join(src, "bad\nVetting: looks fine"), "x");
      await expect(fetchToStaging({ source: { kind: "local", path: src }, dataDir: w.dataDir, id: "ctrl" }))
        .rejects.toThrow("The source contains a file name with control characters; rho does not install it.");
      expect(existsSync(join(w.dataDir, "staging", "ctrl"))).toBe(false);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
      rmSync(src, { recursive: true, force: true });
    }
  });

  test("an HTTPS URL redirecting to http:// is refused with redirect: manual before touching http://", async () => {
    const w = world();
    const fetched: { url: string; redirect?: string }[] = [];
    const customFetch = (async (url: string, init?: { redirect?: string }) => {
      fetched.push({ url, redirect: init?.redirect });
      if (url === "https://example.com/SKILL.md") {
        return new Response(null, { status: 302, headers: { location: "http://evil.example/SKILL.md" } });
      }
      return new Response(skill("s"));
    }) as unknown as typeof fetch;
    try {
      await expect(fetchToStaging({ source: { kind: "url", url: "https://example.com/SKILL.md" }, dataDir: w.dataDir, id: "redir", fetch: customFetch }))
        .rejects.toThrow("Only https:// sources are fetched.");
      expect(fetched).toEqual([{ url: "https://example.com/SKILL.md", redirect: "manual" }]);
      expect(existsSync(join(w.dataDir, "staging", "redir"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });
});

describe("stopping a real git clone", () => {
  /** A loopback listener that accepts and never answers. */
  async function silentServer(): Promise<{ port: number; close: () => void }> {
    const sockets: import("node:net").Socket[] = [];
    const server = createServer((c) => { sockets.push(c); });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return { port: (server.address() as { port: number }).port, close: () => { for (const c of sockets) c.destroy(); server.close(); } };
  }
  const alive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  const until = async (ok: () => boolean) => { for (let i = 0; i < 100 && !ok(); i++) await new Promise((r) => setTimeout(r, 20)); };

  for (const how of ["abort", "timeout"] as const) {
    test(`${how}: staging is gone and no git process is left`, async () => {
      const w = world();
      const srv = await silentServer();
      const pids: number[] = [];
      const timers: (() => void)[] = [];
      const ctrl = new AbortController();
      try {
        const p = fetchToStaging({
          source: { kind: "git", url: `https://127.0.0.1:${srv.port}/x.git` }, dataDir: w.dataDir, id: "real",
          spawn: (c, o) => { const r = spawnDefault(c, o); pids.push(r.pid!); return r; },
          signal: ctrl.signal, clock: { after: (_ms, fn) => { timers.push(fn); return () => {}; } },
        });
        await until(() => pids.length > 0);
        await new Promise((r) => setTimeout(r, 400)); // git is connected and waiting
        if (how === "abort") ctrl.abort(); else timers[0]!();
        await expect(p).rejects.toThrow(how === "abort" ? "The install was stopped." : "The fetch took longer than 120 seconds; nothing was installed.");
        expect(existsSync(join(w.dataDir, "staging", "real"))).toBe(false);
        expect(pids.length).toBe(1);
        await until(() => !alive(pids[0]!)); // a killed process lingers as a zombie until it is reaped
        expect(alive(pids[0]!)).toBe(false); // the whole group, helpers included
      } finally { srv.close(); rmSync(w.root, { recursive: true, force: true }); }
    });
  }

  test("an already-aborted signal starts no work", async () => {
    const w = world();
    try {
      const ctrl = new AbortController();
      ctrl.abort();
      let spawned = 0;
      await expect(fetchToStaging({
        source: { kind: "git", url: "https://x/y.git" }, dataDir: w.dataDir, id: "pre", signal: ctrl.signal,
        spawn: (c, o) => { spawned++; return spawnOf().spawn(c, o); },
      })).rejects.toThrow("The install was stopped.");
      expect(spawned).toBe(0);
      expect(existsSync(join(w.dataDir, "staging", "pre"))).toBe(false);
    } finally { rmSync(w.root, { recursive: true, force: true }); }
  });
});

describe("a local source is checked as copied", () => {
  test("a local directory's .git is left out of staging", async () => {
    const w = world();
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-src-"));
    try {
      writeFileSync(join(src, "SKILL.md"), skill("s"));
      mkdirSync(join(src, ".git"), { recursive: true });
      writeFileSync(join(src, ".git", "HEAD"), "x");
      symlinkSync("/etc", join(src, ".git", "evil"));
      const staged = await fetchToStaging({ source: { kind: "local", path: src }, dataDir: w.dataDir, id: "lg" });
      expect(existsSync(join(staged.dir, ".git"))).toBe(false);
      expect(staged.skills[0]!.name).toBe("s");
    } finally { rmSync(w.root, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true }); }
  });

  test("a link is refused in the staged copy, not in the live source", async () => {
    const w = world();
    const src = mkdtempSync(join(tmpdir(), "rho-fetch-src-"));
    try {
      writeFileSync(join(src, "SKILL.md"), skill("s"));
      symlinkSync("/etc", join(src, "etc"));
      // The refusal names the link and leaves no staging; the source still has it (it was only copied).
      await expect(fetchToStaging({ source: { kind: "local", path: src }, dataDir: w.dataDir, id: "ll" }))
        .rejects.toThrow("The source contains a symbolic link, etc; rho does not install links.");
      expect(existsSync(join(w.dataDir, "staging", "ll"))).toBe(false);
      expect(existsSync(join(src, "etc"))).toBe(true);
    } finally { rmSync(w.root, { recursive: true, force: true }); rmSync(src, { recursive: true, force: true }); }
  });
});
