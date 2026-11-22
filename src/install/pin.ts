/** Pinning an MCP server command at install time (plan 4, task 3). */

/** What pinCommand needs of fetch: just enough for a registry lookup. Injectable for tests. */
export type FetchLike = (url: string) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface PinResult {
  command: string;
  pinned: boolean;
  /** Where the package was pinned to, or why it was not. */
  note: string;
}

/** Flags that take their value as the next token; the value is not the package. */
const VALUE_FLAGS = new Set(["-p", "--package", "--registry", "--from", "--index-url", "-i", "--python", "--with", "--with-editable", "--tool"]);

/** A package token is the first non-flag argument; a flag's value and a path (`.`, `./x`, `/x`) are not one. */
function packageToken(tokens: string[]): string | undefined {
  let i = 1;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (VALUE_FLAGS.has(t)) { i += 2; continue; }          // the flag's value is skipped
    if (t.startsWith("-")) { i += 1; continue; }            // a boolean flag
    if (t.startsWith(".") || t.startsWith("/")) return undefined; // a positional path, not a package
    return t;
  }
  return undefined;
}

/** `pkg@1.2.3` or `@scope/pkg@1.2.3` already names a version; a bare `@scope/pkg` does not. */
function hasNpmVersion(pkg: string): boolean {
  const at = pkg.lastIndexOf("@");
  return at > 0 && pkg.length > at + 1;
}

function registryUrl(registry: "npm" | "pypi", pkg: string): string {
  return registry === "npm" ? `https://registry.npmjs.org/${pkg}/latest` : `https://pypi.org/pypi/${pkg}/json`;
}

/** The latest version the registry reports, fetched over HTTPS — nothing is ever executed. */
async function latestVersion(o: { registry: "npm" | "pypi"; pkg: string; fetch: FetchLike }): Promise<{ version: string } | { error: string }> {
  const label = o.registry === "npm" ? "npm" : "PyPI";
  try {
    const res = await o.fetch(registryUrl(o.registry, o.pkg));
    if (!res.ok) return { error: `${label} replied ${res.status} for ${o.pkg}` };
    const body = (await res.json()) as { version?: unknown; info?: { version?: unknown } };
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
export async function pinCommand(o: { command: string; fetch?: FetchLike }): Promise<PinResult> {
  const fetcher: FetchLike = o.fetch ?? ((url) => fetch(url));
  const tokens = o.command.trim().split(/\s+/).filter((t) => t !== "");
  if (tokens.length === 0) return { command: o.command, pinned: false, note: "not pinned: no command" };

  const runner = tokens[0];
  const registry = runner === "npx" ? ("npm" as const) : runner === "uvx" ? ("pypi" as const) : undefined;
  if (registry === undefined) return { command: o.command, pinned: false, note: "not pinned: only npx and uvx commands are pinned" };

  const pkg = packageToken(tokens);
  if (pkg === undefined) return { command: o.command, pinned: false, note: "not pinned: no registry package in the command" };

  if (registry === "npm" && hasNpmVersion(pkg)) return { command: o.command, pinned: false, note: `not pinned: ${pkg} already names a version` };
  if (registry === "pypi" && pkg.includes("==")) return { command: o.command, pinned: false, note: `not pinned: ${pkg} already names a version` };

  const name = registry === "npm" ? pkg.replace(/@$/, "") : pkg;
  const found = await latestVersion({ registry, pkg: name, fetch: fetcher });
  if ("error" in found) return { command: o.command, pinned: false, note: `not pinned: ${found.error}` };

  const pinned = registry === "npm" ? `${name}@${found.version}` : `${name}==${found.version}`;
  const command = tokens.map((t) => (t === pkg ? pinned : t)).join(" ");
  return { command, pinned: true, note: `pinned to ${pinned} (${registry === "npm" ? "npm" : "PyPI"} latest)` };
}
