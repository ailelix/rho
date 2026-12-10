/** Writing/removing approved skills and MCP servers in the agent dir. */
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";

const stripBom = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text);

export function entryExists(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const plainName = (name: string): boolean => PLAIN_NAME.test(name) && !name.includes("..");
export const notPlainName = (name: string): string =>
  `"${name}" is not a valid skill name (use letters, digits, ".", "_" and "-", up to 64 characters).`;

export function insideDir(dir: string, child: string): boolean {
  const rel = relative(resolve(dir), resolve(child));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`));
}

/** Whether any entry under `dir` (excluding `.git`) is not a regular file or directory. */
export function hasNonRegular(dir: string): boolean {
  for (const name of readdirSync(dir)) {
    if (name === ".git") continue;
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) {
      if (hasNonRegular(full)) return true;
    } else if (!st.isFile()) {
      return true;
    }
  }
  return false;
}

/** Copies the staged skill directory into `<agentDir>/skills/<name>`; refuses duplicates or escaping paths. */
export function applySkill(o: {
  stagingDir: string;
  stagedPath: string;
  agentDir: string;
  name: string;
}): { name: string } | { error: string } {
  if (!plainName(o.name)) return { error: notPlainName(o.name) };
  const skills = join(o.agentDir, "skills");
  const dest = join(skills, o.name);
  const from = resolve(o.stagingDir, o.stagedPath);
  if (!insideDir(skills, dest) || dest === skills || !insideDir(o.stagingDir, from)) {
    return { error: `Invalid skill source or destination for "${o.name}".` };
  }
  if (existsSync(o.stagingDir) && existsSync(from)) {
    if (!insideDir(realpathSync(o.stagingDir), realpathSync(from))) {
      return { error: `Skill source "${o.stagedPath}" leaves staging.` };
    }
  }
  if (!existsSync(join(from, "SKILL.md"))) return { error: `Staged skill "${o.name}" has no SKILL.md.` };
  if (hasNonRegular(from)) return { error: `Staged skill "${o.name}" contains non-regular files.` };
  if (entryExists(dest)) return { error: `A skill named ${o.name} is already installed; remove it first.` };
  mkdirSync(dest, { recursive: true });
  cpSync(from, dest, { recursive: true, dereference: false, filter: (src) => basename(src) !== ".git" });
  return { name: o.name };
}

/** Removes an installed skill from `<agentDir>/skills/<name>`. */
export function removeSkill(o: { agentDir: string; name: string }): { name: string } | { error: string } {
  if (!plainName(o.name)) return { error: notPlainName(o.name) };
  const skills = join(o.agentDir, "skills");
  const target = join(skills, o.name);
  if (!insideDir(skills, target) || target === skills) return { error: notPlainName(o.name) };
  if (!existsSync(join(target, "SKILL.md"))) return { error: `No skill named ${o.name}.` };
  rmSync(target, { recursive: true, force: true });
  return { name: o.name };
}

/** A server name: a key in `mcp.json`, up to 64 chars. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** pi expands `$VAR`/`!cmd` in env/headers; a literal value's dollars are doubled cleanly. */
export function escapeEnvValue(v: string): string {
  return v.split("$").join("$$");
}

/** Whether a value is rho's own `${NAME}` reference to a secret in `.env`. */
export function isEnvReference(v: string): boolean {
  return /^\$\{[A-Z_][A-Z0-9_]*\}$/.test(v);
}

/** Escapes `$` literals while keeping authorized `${VAR}` / `$VAR` references and approved `!command`s intact. */
function escapeConfigValue(raw: string, allowedRefs?: ReadonlySet<string>): string {
  if (raw.startsWith("!")) return raw;
  if (!allowedRefs) return isEnvReference(raw) ? raw : escapeEnvValue(raw);
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const dollar = raw.indexOf("$", i);
    if (dollar < 0) { out += raw.slice(i); break; }
    out += raw.slice(i, dollar);
    const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(raw.slice(dollar));
    if (braced && allowedRefs.has(braced[1]!)) {
      out += braced[0]!;
      i = dollar + braced[0]!.length;
      continue;
    }
    const bare = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(raw.slice(dollar));
    if (bare && allowedRefs.has(bare[1]!)) {
      out += bare[0]!;
      i = dollar + bare[0]!.length;
      continue;
    }
    out += "$$";
    i = dollar + 1;
  }
  return out;
}

function escapeStringRecord(raw: unknown, allowedRefs?: ReadonlySet<string>): Record<string, unknown> | unknown {
  if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).map(([k, v]) => [
      k,
      typeof v === "string" ? escapeConfigValue(v, allowedRefs) : v,
    ]),
  );
}

/** Checks that an MCP server name is valid and has no exact or namespace conflict in `mcp.json`. */
export function checkMcpSlot(agentDir: string, name: string): string | undefined {
  if (!MCP_NAME.test(name)) return `The MCP server name "${name}" may use only letters, digits, "_" and "-", at most 64 of them.`;
  const file = join(agentDir, "mcp.json");
  if (!existsSync(file)) return undefined;
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(stripBom(readFileSync(file, "utf8"))) as Record<string, unknown>;
  } catch {
    return "mcp.json is not valid JSON; fix it first.";
  }
  const servers = (doc.mcpServers ?? {}) as Record<string, unknown>;
  if (servers[name] !== undefined) return `An MCP server named ${name} is already configured.`;
  const ns = mcpNamespace(name);
  const clash = Object.keys(servers).find((k) => mcpNamespace(k) === ns);
  if (clash !== undefined) return `An MCP server conflicting with "${name}" (${clash}) is already configured.`;
  return undefined;
}

/** Writes JSON through a temp file and a rename; `mode` is set when the temp file is created, so a secret file is never readable by others, even briefly. */
export function writeJsonAtomic(file: string, doc: Record<string, unknown>, mode?: number): void {
  const tmp = `${file}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, mode === undefined ? undefined : { mode });
  try {
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Merges a clean MCP server entry (no `mcp-exec` wrapping) into `<agentDir>/mcp.json`. */
export function applyMcp(o: {
  agentDir: string;
  name: string;
  server: Record<string, unknown>;
  secretNames?: readonly string[];
}): { name: string } | { error: string } {
  const err = checkMcpSlot(o.agentDir, o.name);
  if (err) return { error: err };
  const allowedRefs = o.secretNames ? new Set(o.secretNames) : undefined;
  const server = { ...o.server };
  if (server.env !== undefined) server.env = escapeStringRecord(server.env, allowedRefs);
  if (server.headers !== undefined) server.headers = escapeStringRecord(server.headers, allowedRefs);
  const file = join(o.agentDir, "mcp.json");
  let doc: Record<string, unknown> = {};
  if (existsSync(file)) {
    try {
      doc = JSON.parse(stripBom(readFileSync(file, "utf8"))) as Record<string, unknown>;
    } catch {
      return { error: "mcp.json is not valid JSON; fix it first." };
    }
  }
  mkdirSync(o.agentDir, { recursive: true });
  const servers = (doc.mcpServers ?? {}) as Record<string, unknown>;
  if (servers[o.name] !== undefined) return { error: `An MCP server named ${o.name} is already configured.` };
  const ns = mcpNamespace(o.name);
  const clash = Object.keys(servers).find((k) => mcpNamespace(k) === ns);
  if (clash !== undefined) return { error: `An MCP server conflicting with "${o.name}" (${clash}) is already configured.` };
  servers[o.name] = server;
  doc.mcpServers = servers;
  writeJsonAtomic(file, doc);
  return { name: o.name };
}

/** Removes an MCP server from `<agentDir>/mcp.json`. */
export function removeMcp(o: { agentDir: string; name: string }): { name: string } | { error: string } {
  const file = join(o.agentDir, "mcp.json");
  if (!existsSync(file)) return { error: `No MCP server named ${o.name}.` };
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(stripBom(readFileSync(file, "utf8"))) as Record<string, unknown>;
  } catch {
    return { error: "mcp.json is not valid JSON; fix it first." };
  }
  const servers = (doc.mcpServers ?? {}) as Record<string, unknown>;
  if (servers[o.name] === undefined) return { error: `No MCP server named ${o.name}.` };
  delete servers[o.name];
  doc.mcpServers = servers;
  writeJsonAtomic(file, doc);
  return { name: o.name };
}

/**
 * Moves an MCP server's OAuth state to a new server name. pi keeps it in `<agentDir>/mcp-auth.json` keyed by
 * `<mcpNamespace(name)>|<server URL>`, so without the move a renamed server would have to sign in again. A missing or
 * unreadable file means there is nothing to move.
 */
export function renameMcpAuthState(agentDir: string, from: string, to: string): void {
  const file = join(agentDir, "mcp-auth.json");
  if (!existsSync(file)) return;
  let states: Record<string, unknown>;
  try {
    states = JSON.parse(stripBom(readFileSync(file, "utf8"))) as Record<string, unknown>;
  } catch {
    return;
  }
  const oldPrefix = `${mcpNamespace(from)}|`;
  const newPrefix = `${mcpNamespace(to)}|`;
  if (oldPrefix === newPrefix) return;
  let moved = false;
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(states)) {
    if (k.startsWith(oldPrefix)) {
      next[newPrefix + k.slice(oldPrefix.length)] = v;
      moved = true;
    } else next[k] = v;
  }
  if (!moved) return;
  writeJsonAtomic(file, next, 0o600);
}
