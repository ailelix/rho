/** Pinning an MCP server command at install time (plan 4, task 3). */

import { withLimit, type Clock } from "./limits.ts";

/** What pinCommand needs of fetch: just enough for a registry lookup. Injectable for tests. */
export type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const LOOKUP_SECONDS = 15;

export interface PinResult {
  command: string;
  pinned: boolean;
  /** Where the package was pinned to, or why it was not. */
  note: string;
}

/** Flags that take their value as the next token; the value is not the package unless it is the runner's package flag. */
const VALUE_FLAGS = new Set(["-p", "--package", "--registry", "--from", "--index-url", "-i", "--python", "--with", "--with-editable", "--tool"]);
/** The flags that name the package to run from: `npx -p <pkg> <bin>`, `uvx --from <pkg> <bin>`. */
const PACKAGE_FLAGS = new Set(["-p", "--package", "--from"]);

/** A registry package is a bare name: no path, URL or VCS reference. */
const isRegistryName = (t: string) => !/^[./]|:/.test(t);

/**
 * The token to pin: the value of the package flag when there is one (the bin after it is only a name
 * in that package), else the first non-flag argument. A flag's other values and a path are not packages.
 */
function packageToken(tokens: string[]): { index: number; value: string } | undefined {
  let first: number | undefined;
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (PACKAGE_FLAGS.has(t)) return tokens[i + 1] !== undefined && isRegistryName(tokens[i + 1]!) ? { index: i + 1, value: tokens[i + 1]! } : undefined;
    if (t.startsWith("--package=")) return isRegistryName(t.slice(10)) ? { index: i, value: t.slice(10) } : undefined;
    if (VALUE_FLAGS.has(t)) { i += 2; continue; }          // the flag's value is skipped
    if (t.startsWith("-")) { i += 1; continue; }            // a boolean flag
    first ??= i;
    i += 1;
  }
  const t = first === undefined ? undefined : tokens[first]!;
  // A positional path, not a package.
  return t === undefined || !isRegistryName(t) ? undefined : { index: first!, value: t };
}

/** `pkg@1.2.3` or `@scope/pkg@1.2.3` already names a version; a bare `@scope/pkg` and `pkg@latest` do not. */
function hasNpmVersion(pkg: string): boolean {
  const at = pkg.lastIndexOf("@");
  return at > 0 && pkg.length > at + 1 && pkg.slice(at + 1) !== "latest";
}

function registryUrl(registry: "npm" | "pypi", pkg: string): string {
  return registry === "npm" ? `https://registry.npmjs.org/${pkg}/latest` : `https://pypi.org/pypi/${pkg}/json`;
}

/** The latest version the registry reports, fetched over HTTPS — nothing is ever executed. */
async function latestVersion(o: { registry: "npm" | "pypi"; pkg: string; fetch: FetchLike; signal?: AbortSignal; clock?: Clock }): Promise<{ version: string } | { error: string }> {
  const label = o.registry === "npm" ? "npm" : "PyPI";
  try {
    const lookup = { ms: LOOKUP_SECONDS * 1000, tooSlow: `the lookup took longer than ${LOOKUP_SECONDS} seconds`, ...(o.signal ? { signal: o.signal } : {}), ...(o.clock ? { clock: o.clock } : {}) };
    const got = await withLimit(lookup, async (signal) => {
      const res = await o.fetch(registryUrl(o.registry, o.pkg), { signal });
      return res.ok ? { res, body: (await res.json()) as { version?: unknown; info?: { version?: unknown } } } : { res };
    });
    const { res } = got;
    if (!res.ok) return { error: `${label} replied ${res.status} for ${o.pkg}` };
    const body = got.body!;
    const version = o.registry === "npm" ? body.version : body.info?.version;
    if (typeof version !== "string" || version === "") return { error: `${label} reported no version for ${o.pkg}` };
    return { version };
  } catch (e) {
    return { error: `could not reach ${label} for ${o.pkg} (${e instanceof Error ? e.message : String(e)})` };
  }
}

/**
 * `npx -y <pkg>` becomes `npx -y <pkg>@<version>`, `uvx <pkg>` becomes `uvx <pkg>==<version>`,
 * where the version is the registry's latest (npm for npx, PyPI for uvx), fetched over HTTPS.
 * Any other command shape is returned as it is, reported `not pinned`; so is a lookup that fails.
 */
export async function pinCommand(o: { command: string; fetch?: FetchLike; signal?: AbortSignal; clock?: Clock }): Promise<PinResult> {
  const fetcher: FetchLike = o.fetch ?? ((url, init) => fetch(url, init));
  const tokens = o.command.trim().split(/\s+/).filter((t) => t !== "");
  if (tokens.length === 0) return { command: o.command, pinned: false, note: "not pinned: no command" };

  const runner = tokens[0];
  const registry = runner === "npx" ? ("npm" as const) : runner === "uvx" ? ("pypi" as const) : undefined;
  if (registry === undefined) return { command: o.command, pinned: false, note: "not pinned: only npx and uvx commands are pinned" };

  const found = packageToken(tokens);
  if (found === undefined) return { command: o.command, pinned: false, note: "not pinned: no registry package in the command" };
  // `pkg@latest` asks for whatever is current: resolve it, the same as a bare name.
  const pkg = found.value.replace(/@latest$/, "");
  const shown = found.value;

  if (registry === "npm" && hasNpmVersion(pkg)) return { command: o.command, pinned: false, note: `not pinned: ${shown} already names a version` };
  if (registry === "pypi" && pkg.includes("==")) return { command: o.command, pinned: false, note: `not pinned: ${shown} already names a version` };

  const name = registry === "npm" ? pkg.replace(/@$/, "") : pkg;
  const latest = await latestVersion({ registry, pkg: name, fetch: fetcher, ...(o.signal ? { signal: o.signal } : {}), ...(o.clock ? { clock: o.clock } : {}) });
  if ("error" in latest) return { command: o.command, pinned: false, note: `not pinned: ${latest.error}` };

  const pinned = registry === "npm" ? `${name}@${latest.version}` : `${name}==${latest.version}`;
  // `--package=<pkg>` carries its flag along; every other form is the token alone.
  const replacement = tokens[found.index]!.startsWith("--package=") ? `--package=${pinned}` : pinned;
  const command = tokens.map((t, i) => (i === found.index ? replacement : t)).join(" ");
  return { command, pinned: true, note: `pinned to ${pinned} (${registry === "npm" ? "npm" : "PyPI"} latest)` };
}
