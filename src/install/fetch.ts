/** Fetching an install source into a staging directory (plan 4, task 1). Staging never runs fetched code. */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import { skillNameOf, type Source } from "./source.ts";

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

/** The subset of Bun.spawn fetchToStaging needs: run a command, report exit and stdout. */
export type SpawnLike = (command: string[], o: { cwd?: string }) => {
  exited: Promise<number>;
  stdout: ReadableStream<Uint8Array>;
};

const spawnDefault: SpawnLike = (command, o) => Bun.spawn(command, { cwd: o.cwd, stdout: "pipe", stderr: "pipe" });

/** Runs a command to completion under the staging rules; throws with its stderr-free exit code. */
async function run(spawn: SpawnLike, command: string[], cwd?: string): Promise<string> {
  const p = spawn(command, cwd === undefined ? {} : { cwd });
  const [code, out] = await Promise.all([p.exited, new Response(p.stdout).text()]);
  if (code !== 0) throw new Error(`${command[0]} exited ${code}`);
  return out;
}

/** The skill directories directly under `dir`: each holds a SKILL.md. */
function scanSkills(dir: string): { name: string; dir: string }[] {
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
    const name = skillNameOf(readFileSync(join(dir, "SKILL.md"), "utf8"), basename(dir));
    out.push({ name, dir: "." });
  }
  return out;
}

/**
 * Fetches the source into `<dataDir>/staging/<id>`, replacing anything already there. Git sources are
 * cloned shallowly (a clone runs no hooks) and their commit recorded; url sources download one SKILL.md;
 * local sources are copied, never moved. Nothing fetched is ever executed.
 */
export async function fetchToStaging(o: { source: Source; dataDir: string; id: string; spawn?: SpawnLike; fetch?: typeof fetch }): Promise<Staged> {
  const dir = posix.join(o.dataDir.replaceAll("\\", "/"), "staging", o.id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const spawn = o.spawn ?? spawnDefault;
  const staged: Staged = { dir, skills: [], skipped: [] };

  if (o.source.kind === "git") {
    // --depth 1: one commit, no checkout hooks, and the commit it pins is shown to the owner.
    await run(spawn, ["git", "clone", "--depth", "1", o.source.url, dir]);
    staged.commit = (await run(spawn, ["git", "rev-parse", "--short", "HEAD"], dir)).trim();
    if (o.source.path !== undefined) {
      const picked = join(dir, o.source.path);
      if (!existsSync(picked)) throw new Error(`the source has no ${o.source.path}`);
      const keep = `${dir}~keep`;
      cpSync(picked, keep, { recursive: true });
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true });
      cpSync(join(keep, "."), dir, { recursive: true });
      rmSync(keep, { recursive: true, force: true });
    }
  } else if (o.source.kind === "url") {
    const res = await (o.fetch ?? fetch)(o.source.url);
    if (!res.ok) throw new Error(`the URL replied ${res.status}`);
    const body = await res.text();
    const name = skillNameOf(body, basename(new URL(o.source.url).pathname));
    mkdirSync(join(dir, name), { recursive: true });
    writeFileSync(join(dir, name, "SKILL.md"), body);
  } else {
    const p = o.source.path;
    if (!existsSync(p)) throw new Error(`${p} does not exist`);
    cpSync(p, dir, { recursive: true });
  }

  staged.skills = scanSkills(dir);
  if (staged.skills.length === 0) throw new Error("no skill found in the source (no directory with a SKILL.md)");
  if (o.source.kind !== "url" && o.source.path === undefined && staged.skills.length > 1) {
    throw new Error(`The source holds several skills: ${staged.skills.map((s) => s.name).join(", ")}. Give a path (#<path>) to pick one.`);
  }
  return staged;
}
