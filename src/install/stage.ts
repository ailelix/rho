/**
 * Staging session for `/install` and `install`: fetches git repositories, HTTP/HTTPS files or archives,
 * local directories/files, and pinned npm/PyPI packages into `<stagingDir>/<slot>`.
 * Keeps size (50 MiB), time (60 s), and entry limits; strips `.git`; skips and records symbolic links.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, posix, relative, resolve, sep } from "node:path";
import { fetchUrlWithFinal, withLimit, type Clock, type FetchResponseLike } from "./limits.ts";
import { ARCHIVE_LIMIT, extractTarGz, extractZip, fetchPackage, MiB, readBodyCapped, TOO_BIG, TOO_MANY } from "./package.ts";
import { pinCommand, runnerRegistry, type PinResult } from "./pin.ts";

const GIT_SECONDS = 60;
const TOO_SLOW_GIT = `The fetch took longer than ${GIT_SECONDS} seconds.`;
const MAX_LOCAL_ENTRIES = 10_000;

export interface SpawnResult {
  exited: Promise<number>;
  stdout?: ReadableStream<Uint8Array> | null;
  stderr?: ReadableStream<Uint8Array> | null;
  kill(): void;
}

export type SpawnLike = (cmd: string[], opts: { env?: Record<string, string>; cwd?: string }) => SpawnResult;

const GIT_ENV: Record<string, string> = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: process.env.HOME ?? homedir(),
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/bin/false",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  LC_ALL: "C",
};

const defaultSpawn: SpawnLike = (cmd, opts) => {
  const proc = Bun.spawn(cmd, {
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    env: opts.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exited: proc.exited,
    stdout: proc.stdout,
    stderr: proc.stderr,
    kill: () => proc.kill("SIGKILL"),
  };
};

async function runGit(spawn: SpawnLike, args: string[], signal: AbortSignal, exits: Promise<unknown>[], cwd?: string): Promise<string> {
  const proc = spawn(["git", ...args], { env: GIT_ENV, ...(cwd ? { cwd } : {}) });
  exits.push(proc.exited.catch(() => {}));
  const onAbort = () => proc.kill();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      proc.stdout ? new Response(proc.stdout).text() : Promise.resolve(""),
      proc.stderr ? new Response(proc.stderr).text() : Promise.resolve(""),
    ]);
    if (signal.aborted) throw new Error(TOO_SLOW_GIT);
    if (code !== 0) throw new Error(stderr.trim() || `git ${args[0]} failed (exit ${code})`);
    return stdout;
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function settled(exits: Promise<unknown>[], ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(exits), new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}

/** Walks `dir`, removes any symbolic links (recording relative paths), and enforces byte/file caps. */
export function scanAndStripSymlinks(
  dir: string,
  maxBytes = ARCHIVE_LIMIT,
): { files: number; bytes: number; skippedSymlinks: string[] } {
  let files = 0;
  let bytes = 0;
  const skippedSymlinks: string[] = [];
  const walk = (cur: string, relBase: string) => {
    for (const name of readdirSync(cur).sort()) {
      const full = join(cur, name);
      const rel = relBase ? posix.join(relBase, name) : name;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        unlinkSync(full);
        skippedSymlinks.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        files++;
        if (files > MAX_LOCAL_ENTRIES) throw new Error(TOO_MANY);
        bytes += st.size;
        if (bytes > maxBytes) throw new Error(TOO_BIG);
      }
    }
  };
  walk(dir, "");
  return { files, bytes, skippedSymlinks };
}

/** Recursively copies regular files from `src` to `dst`, skipping `.git` and symbolic links within caps. */
function copySafeDir(
  src: string,
  dst: string,
  maxBytes = ARCHIVE_LIMIT,
): { files: number; skippedSymlinks: string[] } {
  let files = 0;
  let bytes = 0;
  const skippedSymlinks: string[] = [];
  mkdirSync(dst, { recursive: true });
  const walk = (sDir: string, dDir: string, relBase: string) => {
    for (const name of readdirSync(sDir).sort()) {
      if (name === ".git") continue;
      const sPath = join(sDir, name);
      const dPath = join(dDir, name);
      const rel = relBase ? posix.join(relBase, name) : name;
      const st = lstatSync(sPath);
      if (st.isSymbolicLink()) {
        skippedSymlinks.push(rel);
        continue;
      }
      if (st.isDirectory()) {
        mkdirSync(dPath, { recursive: true });
        walk(sPath, dPath, rel);
      } else if (st.isFile()) {
        files++;
        if (files > MAX_LOCAL_ENTRIES) throw new Error(TOO_MANY);
        bytes += st.size;
        if (bytes > maxBytes) throw new Error(TOO_BIG);
        copyFileSync(sPath, dPath);
      }
    }
  };
  walk(src, dst, "");
  return { files, skippedSymlinks };
}

function expandHome(raw: string): string {
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith(sep));
}

/**
 * Resolves a local source and returns its real path when it lies inside one of `roots`, lexically and after
 * `realpathSync` (so neither `..` nor a symlinked parent can leave the roots); otherwise returns an error.
 */
function confineLocal(source: string, roots: readonly string[]): { path: string } | { error: string } {
  const denied = roots.length === 0
    ? `Local paths cannot be staged here: ${source}`
    : `Local paths must be inside ${roots.join(" or ")}; copy the files there first: ${source}. Do not stage another source in its place; report this as unclear.`;
  const lexical = resolve(expandHome(source));
  const real = roots.flatMap((r) => (existsSync(r) ? [realpathSync(r)] : []));
  if (!roots.some((r) => within(resolve(r), lexical)) && !real.some((r) => within(r, lexical))) return { error: denied };
  if (!existsSync(lexical)) return { error: `Source not found: ${source}` };
  if (lstatSync(lexical).isSymbolicLink()) return { error: `Source is a symbolic link and was skipped: ${source}` };
  const resolved = realpathSync(lexical);
  return real.some((r) => within(r, resolved)) ? { path: resolved } : { error: denied };
}

interface GitSource {
  cloneUrl: string;
  branch?: string;
  subpath?: string;
}

const GIT_FORGES = new Set(["github.com", "gitlab.com", "codeberg.org", "bitbucket.org"]);

const SAFE_GIT_ARG = (s: string): boolean => s !== "" && !s.startsWith("-") && !/[\x00-\x1f\x7f\s]/.test(s);
const SCP_GIT_RE = /^git@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+$/;
const ALLOWED_GIT_SCHEMES = new Set(["https:", "http:", "ssh:", "git:"]);

function validCloneTarget(base: string): boolean {
  if (!SAFE_GIT_ARG(base)) return false;
  if (SCP_GIT_RE.test(base)) return true;
  try {
    const u = new URL(base);
    return ALLOWED_GIT_SCHEMES.has(u.protocol);
  } catch {
    return false;
  }
}

function parseGitSource(raw: string): GitSource | undefined {
  const hashIdx = raw.indexOf("#");
  const base = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const frag = hashIdx >= 0 ? raw.slice(hashIdx + 1).replace(/^\/+|\/+$/g, "") : undefined;
  const subpath = frag || undefined;

  if (base.startsWith("git@") || base.startsWith("ssh://") || base.startsWith("git://") || base.endsWith(".git")) {
    if (!validCloneTarget(base)) return undefined;
    return { cloneUrl: base, ...(subpath ? { subpath } : {}) };
  }
  let url: URL;
  try { url = new URL(base); } catch { return undefined; }
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const segs = url.pathname.split("/").filter(Boolean);
  if (!GIT_FORGES.has(url.hostname) || segs.length < 2) return undefined;
  // Archive downloads hosted on forge URLs stay archive downloads, not git clones.
  if (/\.(tar\.gz|tgz|zip)$/i.test(url.pathname)) return undefined;
  const repoUrl = `${url.origin}/${segs[0]}/${segs[1]!.replace(/\.git$/, "")}`;
  if (segs.length === 2) return { cloneUrl: repoUrl, ...(subpath ? { subpath } : {}) };
  if (segs[2] === "tree" && segs.length >= 4) {
    const branch = segs[3]!;
    if (!SAFE_GIT_ARG(branch)) return undefined;
    const rest = segs.slice(4).join("/");
    const picked = [rest, subpath].filter(Boolean).join("/") || undefined;
    return { cloneUrl: repoUrl, branch, ...(picked ? { subpath: picked } : {}) };
  }
  return undefined;
}

/** Normalizes GitHub/GitLab `/blob/<ref>/path` web URLs to raw file download URLs. */
function normalizeDownloadUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const segs = u.pathname.split("/").filter(Boolean);
    if (u.hostname === "github.com" && segs.length >= 5 && segs[2] === "blob") {
      return `https://raw.githubusercontent.com/${segs[0]}/${segs[1]}/${segs[3]}/${segs.slice(4).join("/")}`;
    }
    if ((u.hostname === "gitlab.com" || u.hostname === "codeberg.org") && segs.length >= 5 && segs[2] === "blob") {
      return `${u.origin}/${segs[0]}/${segs[1]}/raw/branch/${segs[3]}/${segs.slice(4).join("/")}`;
    }
  } catch { /* return as-is */ }
  return raw;
}

function asRunnerCommand(raw: string): string | undefined {
  const trimmed = raw.trim();
  const first = trimmed.split(/\s+/, 1)[0] ?? "";
  if (first && runnerRegistry(first) !== undefined) return trimmed;
  if (trimmed.startsWith("npm:")) return `npx -y ${trimmed.slice(4).trim()}`;
  if (trimmed.startsWith("pypi:")) return `uvx ${trimmed.slice(5).trim()}`;
  return undefined;
}

export interface StagedSlot {
  /** Directory name relative to the session's `stagingDir`, e.g. `"1"`. */
  slot: string;
  /** Preferred inspection/skill path relative to `stagingDir` (e.g. `"1"` or `"1/skills/pdf"`). */
  stagedPath: string;
  dir: string;
  source: string;
  commit?: string;
  pinned?: PinResult;
  skippedSymlinks: string[];
  fileCount: number;
}

export interface StagingSession {
  readonly stagingDir: string;
  stage(source: string, signal?: AbortSignal): Promise<StagedSlot>;
  slots(): readonly StagedSlot[];
  skippedSymlinks(): string[];
  hasPinnedPackage(registry: "npm" | "pypi", name: string, version: string): boolean;
}

export function createStagingSession(o: {
  stagingDir: string;
  fetch?: typeof fetch;
  spawn?: SpawnLike;
  signal?: AbortSignal;
  clock?: Clock;
  /** Directories local sources may come from; a local path outside them (or any local path, when empty) is refused. */
  localRoots?: readonly string[];
}): StagingSession {
  let seq = 0;
  const stagedSlots: StagedSlot[] = [];
  const spawn = o.spawn ?? defaultSpawn;

  return {
    stagingDir: o.stagingDir,
    slots: () => stagedSlots,
    skippedSymlinks: () => [...new Set(stagedSlots.flatMap((s) => s.skippedSymlinks))],
    hasPinnedPackage: (registry, name, version) =>
      stagedSlots.some((s) => s.pinned?.package?.registry === registry && s.pinned.package.name === name && s.pinned.package.version === version),

    async stage(rawSource: string, callSignal?: AbortSignal): Promise<StagedSlot> {
      const source = rawSource.trim();
      if (!source) throw new Error("Give a source to stage (a URL, git repo, local path, or npx/uvx command).");
      const slot = String(++seq);
      const slotDir = join(o.stagingDir, slot);
      mkdirSync(o.stagingDir, { recursive: true });

      const combinedAc = new AbortController();
      const forwardAbort = () => combinedAc.abort();
      if (o.signal?.aborted || callSignal?.aborted) combinedAc.abort();
      else {
        o.signal?.addEventListener("abort", forwardAbort, { once: true });
        callSignal?.addEventListener("abort", forwardAbort, { once: true });
      }
      const effectiveSignal = (o.signal || callSignal) ? combinedAc.signal : undefined;

      const exits: Promise<unknown>[] = [];
      try {
        const runnerCmd = asRunnerCommand(source);
        if (runnerCmd !== undefined) {
          const pin = await pinCommand({
            command: runnerCmd,
            ...(o.fetch ? { fetch: o.fetch as unknown as NonNullable<Parameters<typeof pinCommand>[0]["fetch"]> } : {}),
            ...(effectiveSignal ? { signal: effectiveSignal } : {}),
            ...(o.clock ? { clock: o.clock } : {}),
          });
          if (!pin.package) {
            throw new Error(pin.unvettable ?? (pin.note || `Could not resolve a registry package for "${runnerCmd}".`));
          }
          const pkg = await fetchPackage({
            pin,
            dir: slotDir,
            ...(o.fetch ? { fetch: o.fetch } : {}),
            ...(effectiveSignal ? { signal: effectiveSignal } : {}),
            ...(o.clock ? { clock: o.clock } : {}),
          });
          const entry: StagedSlot = {
            slot,
            stagedPath: slot,
            dir: slotDir,
            source,
            commit: pkg.commit,
            pinned: pin,
            skippedSymlinks: pkg.skipped.map((p) => posix.join(slot, p)),
            fileCount: pkg.fileCount,
          };
          stagedSlots.push(entry);
          return entry;
        }

        const git = parseGitSource(source);
        if (git) {
          if (!SAFE_GIT_ARG(git.cloneUrl) || (git.branch !== undefined && !SAFE_GIT_ARG(git.branch))) {
            throw new Error(`Invalid git clone source: ${source}`);
          }
          const cloneArgs = ["clone", "--depth", "1", "-c", "core.hooksPath=/dev/null", ...(git.branch ? ["--branch", git.branch] : []), "--", git.cloneUrl, slotDir];
          const commit = await withLimit(
            { ms: GIT_SECONDS * 1000, tooSlow: TOO_SLOW_GIT, ...(effectiveSignal ? { signal: effectiveSignal } : {}), ...(o.clock ? { clock: o.clock } : {}) },
            async (signal) => {
              await runGit(spawn, cloneArgs, signal, exits);
              return (await runGit(spawn, ["rev-parse", "--short", "HEAD"], signal, exits, slotDir)).trim();
            },
          );
          rmSync(join(slotDir, ".git"), { recursive: true, force: true });
          const scan = scanAndStripSymlinks(slotDir, ARCHIVE_LIMIT);
          let stagedPath = slot;
          if (git.subpath) {
            const sub = resolve(slotDir, git.subpath);
            if (!sub.startsWith(`${resolve(slotDir)}/`) && sub !== resolve(slotDir)) {
              throw new Error(`The path "${git.subpath}" leaves the repository.`);
            }
            if (!existsSync(sub)) throw new Error(`Repository has no path "${git.subpath}".`);
            stagedPath = posix.join(slot, git.subpath);
          }
          const entry: StagedSlot = {
            slot,
            stagedPath,
            dir: slotDir,
            source,
            commit,
            skippedSymlinks: scan.skippedSymlinks.map((p) => posix.join(slot, p)),
            fileCount: scan.files,
          };
          stagedSlots.push(entry);
          return entry;
        }

        if (/^https?:\/\//i.test(source)) {
          const fetchUrlStr = normalizeDownloadUrl(source);
          const { raw, finalName } = await withLimit(
            { ms: GIT_SECONDS * 1000, tooSlow: TOO_SLOW_GIT, ...(effectiveSignal ? { signal: effectiveSignal } : {}), ...(o.clock ? { clock: o.clock } : {}) },
            async (signal) => {
              const fetchFn = o.fetch as unknown as ((u: string, i: { signal?: AbortSignal; redirect: "manual" }) => Promise<FetchResponseLike & { ok: boolean; status: number; arrayBuffer?(): Promise<ArrayBuffer> }>) | undefined;
              const { res, url: resolvedUrl } = await fetchUrlWithFinal(fetchUrlStr, { ...(fetchFn ? { fetch: fetchFn } : {}), signal });
              if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${resolvedUrl}`);
              const body = await readBodyCapped(res, ARCHIVE_LIMIT);
              const cd = res.headers?.get("content-disposition") ?? "";
              const cdMatch = /filename\*?=(?:UTF-8''|"?)([^";\r\n"]+)/i.exec(cd);
              const cdName = cdMatch?.[1] ? posix.basename(cdMatch[1].trim()) : "";
              const u = new URL(resolvedUrl);
              const urlLeaf = u.pathname.endsWith("/") ? "" : posix.basename(u.pathname);
              const picked = cdName || urlLeaf;
              const leaf = (!picked || picked === "." || picked === "..") ? "SKILL.md" : picked;
              return { raw: body, finalName: leaf };
            },
          );
          mkdirSync(slotDir, { recursive: true });
          const lower = finalName.toLowerCase();
          const isGzip = lower.endsWith(".tar.gz") || lower.endsWith(".tgz") || (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
          const isZip = !isGzip && (lower.endsWith(".zip") || (raw.length >= 4 && raw[0] === 0x50 && raw[1] === 0x4b && raw[2] === 0x03 && raw[3] === 0x04));
          if (isGzip) {
            const ext = extractTarGz(raw, slotDir);
            const entry: StagedSlot = {
              slot, stagedPath: slot, dir: slotDir, source,
              skippedSymlinks: ext.skipped.map((p) => posix.join(slot, p)),
              fileCount: ext.files,
            };
            stagedSlots.push(entry);
            return entry;
          }
          if (isZip) {
            const ext = extractZip(raw, slotDir);
            const entry: StagedSlot = {
              slot, stagedPath: slot, dir: slotDir, source,
              skippedSymlinks: ext.skipped.map((p) => posix.join(slot, p)),
              fileCount: ext.files,
            };
            stagedSlots.push(entry);
            return entry;
          }
          const safeFile = finalName === "." || finalName === ".." || finalName.includes("..") || finalName.includes("/") ? "SKILL.md" : finalName;
          const { writeFileSync } = await import("node:fs");
          writeFileSync(join(slotDir, safeFile), raw);
          const entry: StagedSlot = { slot, stagedPath: slot, dir: slotDir, source, skippedSymlinks: [], fileCount: 1 };
          stagedSlots.push(entry);
          return entry;
        }

        // Local path fallback, confined to the local roots
        const confined = confineLocal(source, o.localRoots ?? []);
        if ("error" in confined) throw new Error(confined.error);
        const local = confined.path;
        const st = lstatSync(local);
        mkdirSync(slotDir, { recursive: true });
        if (st.isDirectory()) {
          const copied = copySafeDir(local, slotDir, ARCHIVE_LIMIT);
          const entry: StagedSlot = {
            slot, stagedPath: slot, dir: slotDir, source,
            skippedSymlinks: copied.skippedSymlinks.map((p) => posix.join(slot, p)),
            fileCount: copied.files,
          };
          stagedSlots.push(entry);
          return entry;
        }
        if (st.isFile()) {
          if (st.size > ARCHIVE_LIMIT) throw new Error(TOO_BIG);
          const { readFileSync, writeFileSync } = await import("node:fs");
          const buf = readFileSync(local);
          const lower = local.toLowerCase();
          if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
            const ext = extractTarGz(buf, slotDir);
            const entry: StagedSlot = {
              slot, stagedPath: slot, dir: slotDir, source,
              skippedSymlinks: ext.skipped.map((p) => posix.join(slot, p)),
              fileCount: ext.files,
            };
            stagedSlots.push(entry);
            return entry;
          }
          if (lower.endsWith(".zip")) {
            const ext = extractZip(buf, slotDir);
            const entry: StagedSlot = {
              slot, stagedPath: slot, dir: slotDir, source,
              skippedSymlinks: ext.skipped.map((p) => posix.join(slot, p)),
              fileCount: ext.files,
            };
            stagedSlots.push(entry);
            return entry;
          }
          writeFileSync(join(slotDir, basename(local)), buf);
          const entry: StagedSlot = { slot, stagedPath: slot, dir: slotDir, source, skippedSymlinks: [], fileCount: 1 };
          stagedSlots.push(entry);
          return entry;
        }
        throw new Error(`Unsupported source type: ${source}`);
      } catch (e) {
        await settled(exits, 5000);
        rmSync(slotDir, { recursive: true, force: true });
        throw e;
      } finally {
        o.signal?.removeEventListener("abort", forwardAbort);
        callSignal?.removeEventListener("abort", forwardAbort);
      }
    },
  };
}

/** Creates the `stage(source)` tool given to the install subagent. */
export function createStageTool(session: StagingSession): ToolDefinition {
  const tool = {
    name: "stage",
    label: "Stage source",
    description:
      "Fetch a git repository, HTTP/HTTPS URL, local directory/file (only inside the workspace), or npm/PyPI/npx/uvx MCP package into staging for inspection. Automatically pins npx/uvx packages to their current registry version, skips symbolic links, and enforces size/time bounds.",
    parameters: Type.Object({
      source: Type.String({
        description: "Git URL, HTTP(S) URL, local path, or `npx ...` / `uvx ...` / `npm:<pkg>` / `pypi:<pkg>` command",
      }),
    }),
    async execute(_id: string, args: { source: string }, signal?: AbortSignal) {
      try {
        const s = await session.stage(args.source, signal);
        const lines = [
          `Staged at "${s.stagedPath}" (slot "${s.slot}", ${s.fileCount} ${s.fileCount === 1 ? "file" : "files"})`,
          ...(s.commit ? [`Version/commit: ${s.commit}`] : []),
          ...(s.pinned ? [`Pinned command: ${s.pinned.command}`] : []),
          ...(s.skippedSymlinks.length
            ? [`Skipped symlinks: ${s.skippedSymlinks.join(", ")}`]
            : ["Skipped symlinks: none"]),
        ];
        return { content: [{ type: "text" as const, text: lines.join("\n") }], details: undefined };
      } catch (e) {
        return {
          content: [{ type: "text" as const, text: e instanceof Error ? e.message : String(e) }],
          details: undefined,
          isError: true,
        };
      }
    },
  };
  return tool as unknown as ToolDefinition;
}
