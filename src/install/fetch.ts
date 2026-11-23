/** Fetching an install source into a staging directory (plan 4, task 1). Staging never runs fetched code. */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { inside, notPlainName, plainName, skillNameOf, type Source } from "./source.ts";
import { withLimit, type Clock } from "./limits.ts";

export interface Staged {
  /** The staging directory, under `<data_dir>/staging/<id>`. */
  dir: string;
  /** The skill directories found (each holds SKILL.md), relative to dir. */
  skills: { name: string; dir: string }[];
  /** A Claude plugin's `.mcp.json`, when the source is one (task 2 reduces it). */
  mcpJson?: unknown;
  /** What a plugin had that rho skipped (commands, agents, hooks). */
  skipped: string[];
  /** A git source's commit. */
  commit?: string;
}

/** The subset of Bun.spawn fetchToStaging needs: run a command, report exit and stdout, and be killed. */
export type SpawnLike = (command: string[], o: { cwd?: string; env?: Record<string, string | undefined> }) => {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
  kill?: () => void;
};

const spawnDefault: SpawnLike = (command, o) => {
  const p = Bun.spawn(command, { ...(o.cwd !== undefined ? { cwd: o.cwd } : {}), ...(o.env !== undefined ? { env: o.env } : {}), stdout: "pipe", stderr: "pipe" });
  return { exited: p.exited, stdout: p.stdout, kill: () => p.kill() };
};

const MiB = 1024 * 1024;
const GIT_LIMIT = { seconds: 120, bytes: 50 * MiB };
const URL_LIMIT = { seconds: 60, bytes: 1 * MiB };

const tooBig = (mib: number) => `The source is larger than ${mib} MiB; nothing was installed.`;
const tooSlow = (seconds: number) => `The fetch took longer than ${seconds} seconds; nothing was installed.`;

/** Runs a command to completion under the staging rules; killed when `signal` aborts; throws with its stderr-free exit code. */
async function run(spawn: SpawnLike, command: string[], signal: AbortSignal, cwd?: string): Promise<string> {
  // Git never asks for credentials on the terminal: a private source fails instead of hanging.
  const p = spawn(command, { ...(cwd === undefined ? {} : { cwd }), env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  signal.addEventListener("abort", () => p.kill?.(), { once: true });
  const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
  if (code !== 0) throw new Error(`${command[0]} exited ${code}`);
  return out;
}

/** What a tree holds, by lstat: its bytes, and the first symbolic link (outside `.git`, which is never installed). */
function scan(dir: string, base = "", links = true): { bytes: number; link?: string } {
  let bytes = 0;
  let link: string | undefined;
  for (const name of readdirSync(dir)) {
    const rel = base === "" ? name : `${base}/${name}`;
    const st = lstatSync(join(dir, name));
    if (st.isSymbolicLink()) {
      if (links) link ??= rel;
      continue;
    }
    bytes += st.size;
    if (st.isDirectory()) {
      const sub = scan(join(dir, name), rel, links && !(base === "" && name === ".git"));
      bytes += sub.bytes;
      link ??= sub.link;
    }
  }
  return { bytes, ...(link !== undefined ? { link } : {}) };
}

/** Refuses a tree that holds a symbolic link. */
function refuseLinks(dir: string): void {
  const { link } = scan(dir);
  if (link !== undefined) throw new Error(`The source contains a symbolic link, ${link}; rho does not install links.`);
}

/** The `#path` as a real directory inside the clone, or the fixed error: a `..`, an absolute path or a link out all leave it. */
function pickedPath(clone: string, path: string): string {
  const leaves = () => new Error(`The path ${path} leaves the source.`);
  const lexical = resolve(clone, path);
  if (!inside(clone, lexical)) throw leaves();
  if (!existsSync(lexical)) throw new Error(`the source has no ${path}`);
  const real = realpathSync(lexical);
  if (!inside(realpathSync(clone), real)) throw leaves();
  return real;
}

/** Every skill's name is one plain path segment; nothing a source says becomes a path otherwise. */
function checkNames(skills: { name: string }[]): void {
  for (const s of skills) if (!plainName(s.name)) throw new Error(notPlainName(s.name));
}

/** A response body as text, refused as soon as it passes `max` bytes. */
async function readCapped(res: Response, max: number): Promise<string> {
  const over = () => new Error(tooBig(max / MiB));
  if (res.body === null) {
    const text = await res.text();
    if (Buffer.byteLength(text) > max) throw over();
    return text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw over(); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** The skill directories directly under `dir`: each holds a SKILL.md. */
function scanSkills(dir: string, fallback: string): { name: string; dir: string }[] {
  if (!existsSync(dir)) return [];
  const out: { name: string; dir: string }[] = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory() && existsSync(join(full, "SKILL.md"))) {
      out.push({ name, dir: name });
    }
  }
  // A staging that is itself one skill (a url source, or a git source narrowed to one path).
  if (out.length === 0 && existsSync(join(dir, "SKILL.md"))) {
    const name = skillNameOf(readFileSync(join(dir, "SKILL.md"), "utf8"), fallback);
    out.push({ name, dir: "." });
  }
  return out;
}

/**
 * Fetches the source into `<dataDir>/staging/<id>`, replacing anything already there. Git sources are
 * cloned shallowly (a clone runs no hooks, asks for no credentials) and their commit recorded; url
 * sources download one SKILL.md; local sources (a directory or a SKILL.md) are copied, never moved.
 * Nothing fetched is executed. A name, a `#path` or a link that would reach outside the staging is
 * refused, and a throw removes the staging and its `~keep` sibling.
 */
export async function fetchToStaging(o: {
  source: Source; dataDir: string; id: string; spawn?: SpawnLike; fetch?: typeof fetch; signal?: AbortSignal; clock?: Clock;
}): Promise<Staged> {
  const dir = posix.join(o.dataDir.replaceAll("\\", "/"), "staging", o.id);
  const keep = `${dir}~keep`;
  rmSync(dir, { recursive: true, force: true });
  rmSync(keep, { recursive: true, force: true });
  try {
    return await fill(o, dir, keep);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(keep, { recursive: true, force: true });
    throw e;
  }
}

async function fill(o: Parameters<typeof fetchToStaging>[0], dir: string, keep: string): Promise<Staged> {
  mkdirSync(dir, { recursive: true });
  const spawn = o.spawn ?? spawnDefault;
  const staged: Staged = { dir, skills: [], skipped: [] };
  const limit = (l: { seconds: number }) => ({ ms: l.seconds * 1000, tooSlow: tooSlow(l.seconds), ...(o.signal ? { signal: o.signal } : {}), ...(o.clock ? { clock: o.clock } : {}) });
  let fallback = basename(dir);

  if (o.source.kind === "git") {
    const git = o.source;
    // --depth 1: one commit, no checkout hooks, and the commit it pins is shown to the owner.
    staged.commit = await withLimit(limit(GIT_LIMIT), async (signal) => {
      await run(spawn, ["git", "clone", "--depth", "1", git.url, dir], signal);
      return (await run(spawn, ["git", "rev-parse", "--short", "HEAD"], signal, dir)).trim();
    });
    if (scan(dir).bytes > GIT_LIMIT.bytes) throw new Error(tooBig(GIT_LIMIT.bytes / MiB));
    if (git.path !== undefined) {
      const picked = pickedPath(dir, git.path);
      refuseLinks(picked);
      cpSync(picked, keep, { recursive: true, filter: (src) => basename(src) !== ".git" });
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      cpSync(join(keep, "."), dir, { recursive: true });
      rmSync(keep, { recursive: true, force: true });
    } else {
      refuseLinks(dir);
    }
  } else if (o.source.kind === "url") {
    const url = o.source.url;
    const body = await withLimit(limit(URL_LIMIT), async (signal) => {
      const res = await (o.fetch ?? fetch)(url, { signal });
      if (!res.ok) throw new Error(`the URL replied ${res.status}`);
      if (res.url !== "" && !res.url.startsWith("https://")) throw new Error("Only https:// sources are fetched.");
      return readCapped(res, URL_LIMIT.bytes);
    });
    const name = skillNameOf(body, basename(new URL(url).pathname));
    if (!plainName(name)) throw new Error(notPlainName(name));
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), body);
  } else {
    const p = o.source.path;
    if (!existsSync(p)) throw new Error(`${p} does not exist`);
    const st = lstatSync(p);
    if (st.isDirectory()) {
      refuseLinks(p);
      cpSync(p, dir, { recursive: true });
      fallback = basename(resolve(p));
    } else if (st.isFile() && basename(p) === "SKILL.md") {
      copyFileSync(p, join(dir, "SKILL.md"));
      fallback = basename(dirname(resolve(p)));
    } else if (st.isSymbolicLink()) {
      throw new Error(`The source contains a symbolic link, ${basename(p)}; rho does not install links.`);
    } else {
      throw new Error(`${p} is not a directory or a SKILL.md file`);
    }
  }

  staged.skills = scanSkills(dir, fallback);
  if (staged.skills.length === 0) throw new Error("no skill found in the source (no directory with a SKILL.md)");
  checkNames(staged.skills);
  if (o.source.kind !== "url" && o.source.path === undefined && staged.skills.length > 1) {
    throw new Error(`The source holds several skills: ${staged.skills.map((s) => s.name).join(", ")}. Give a path (#<path>) to pick one.`);
  }
  return staged;
}
