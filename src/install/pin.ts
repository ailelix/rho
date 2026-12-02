/** Pinning an MCP server command at install time (plan 4, task 3). */

import { fetchUrl, withLimit, type Clock } from "./limits.ts";

/** What pinCommand needs of fetch: just enough for a registry lookup. Injectable for tests. */
export type FetchLike = (url: string, init?: { signal?: AbortSignal; redirect?: "manual" }) => Promise<{
  ok: boolean;
  status: number;
  url?: string;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
}>;

const LOOKUP_SECONDS = 15;
const VIA_OPTION = "runs a command chosen apart from its package (-p/--from)";

export interface PinnedPackage {
  registry: "npm" | "pypi";
  name: string;
  version: string;
}

export interface PinResult {
  command: string;
  pinned: boolean;
  /** Where the package was pinned to, or why it was not. */
  note: string;
  /** The resolved exact registry package when the command can be fetched and vetted. */
  package?: PinnedPackage;
  /** Why a registry-runner command runs code outside the vetted package and is not vetted. Set instead of `package`. */
  unvettable?: string;
  /** The (pinned) argv, when the caller gave an argv array: every token as written but the package token. */
  argv?: string[];
}

/** A registry package is a bare npm/PyPI token: no path traversal, URL, VCS reference, query/hash, or whitespace. */
function isRegistryName(t: string): boolean {
  if (!t || /^[./]|[:\s?#&\\]|[\x00-\x1f\x7f]|\.\./.test(t)) return false;
  if (t.includes("/")) return /^@[A-Za-z0-9._~-]+\/[A-Za-z0-9._~-]+(?:@[A-Za-z0-9._~+-]+)?$/.test(t);
  return true;
}

/** An exact npm version (e.g. `1.2.3`, `2025.1.2-rc.1`), never a range or dist-tag. */
const EXACT_NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** An exact PyPI version (no wildcards or multi-clause ranges). */
const EXACT_PYPI_VERSION = /^\d+[0-9A-Za-z._-]*$/;

/** Maps a runner program (basename or path) to its package registry, matching `npx`/`npx.cmd` and `uvx`/`uvx.exe`. */
export function runnerRegistry(program: string): "npm" | "pypi" | undefined {
  const base = program.split(/[/\\]/).pop() ?? program;
  if (base === "npx" || base === "npx.cmd") return "npm";
  if (base === "uvx" || base === "uvx.exe") return "pypi";
  return undefined;
}

/** The options rho understands before the first positional; any other one makes the command unvettable. */
const BOOLEAN_OPTIONS: Record<"npm" | "pypi", ReadonlySet<string>> = {
  npm: new Set(["-y", "--yes", "-q", "--quiet"]),
  pypi: new Set(["-q", "--quiet"]),
};
/** The option naming the package to run from: `npx -p <pkg> <bin>`, `uvx --from <pkg> <bin>`. */
const PACKAGE_OPTIONS: Record<"npm" | "pypi", { short?: string; long: string }> = {
  npm: { short: "-p", long: "--package" },
  pypi: { long: "--from" },
};

/**
 * Reads the runner's own options, which all come before the first positional argument (that argument and
 * everything after it belong to the bin, never to rho's package choice). The token to pin is the package option's
 * value when there is one, else the first positional. Any option rho does not know makes the command unvettable.
 */
function packageToken(tokens: string[], registry: "npm" | "pypi"): { index: number; value: string; viaOption: boolean } | { unvettable: string } | undefined {
  const pkgOpt = PACKAGE_OPTIONS[registry];
  let pkg: { index: number; value: string } | undefined;
  let i = 1;
  for (; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!t.startsWith("-")) break; // the first positional
    if (BOOLEAN_OPTIONS[registry].has(t)) continue;
    let found: { index: number; value: string | undefined } | undefined;
    if (t === pkgOpt.long || (pkgOpt.short !== undefined && t === pkgOpt.short)) { found = { index: i + 1, value: tokens[i + 1] }; i++; }
    else if (t.startsWith(`${pkgOpt.long}=`)) found = { index: i, value: t.slice(pkgOpt.long.length + 1) };
    if (found === undefined) {
      const eq = t.indexOf("=");
      return { unvettable: `runs with an option rho does not vet: ${eq > 0 ? t.slice(0, eq) : t}` };
    }
    if (pkg !== undefined) return { unvettable: "runs multiple packages" };
    if (found.value === undefined || !isRegistryName(found.value)) {
      return { unvettable: registry === "npm" ? "--package cannot be resolved to one package version" : "--from points outside PyPI" };
    }
    pkg = { index: found.index, value: found.value };
  }
  if (pkg !== undefined) return { ...pkg, viaOption: true };
  const t = tokens[i];
  // A positional path, not a package.
  return t === undefined || !isRegistryName(t) ? undefined : { index: i, value: t, viaOption: false };
}

/** `pkg@1.2.3` or `@scope/pkg@1.2.3` already names a version; a bare `@scope/pkg` and `pkg@latest` do not. */
function npmVersionSplit(pkg: string): { name: string; version: string } | undefined {
  const at = pkg.lastIndexOf("@");
  if (at <= 0 || pkg.length <= at + 1) return undefined;
  const version = pkg.slice(at + 1);
  if (version === "latest") return undefined;
  return { name: pkg.slice(0, at), version };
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
      const res = await fetchUrl(registryUrl(o.registry, o.pkg), { ...(o.fetch ? { fetch: o.fetch } : {}), signal });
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
export async function pinCommand(o: { command?: string; argv?: readonly string[]; fetch?: FetchLike; signal?: AbortSignal; clock?: Clock }): Promise<PinResult> {
  const fetcher: FetchLike = o.fetch ?? ((url, init) => fetch(url, init));
  // An argv array (a plugin's server) is read as written; only a command string is split on whitespace.
  const tokens = o.argv !== undefined ? [...o.argv] : (o.command ?? "").trim().split(/\s+/).filter((t) => t !== "");
  const asArgv = o.argv !== undefined;
  const command = o.command ?? tokens.join(" ");
  // With -p/--package/--from the command that runs is chosen apart from its package: the version is pinned, but
  // the package is never handed on to be fetched and vetted.
  let viaOption = false;
  const done = (r: Omit<PinResult, "command"> & { command?: string }, argv: string[] = tokens): PinResult => {
    const { package: pkg, ...rest } = r;
    const out = viaOption ? { ...rest, unvettable: r.unvettable ?? VIA_OPTION } : r;
    return { command, ...out, ...(asArgv ? { argv } : {}) };
  };
  if (tokens.length === 0) return done({ pinned: false, note: "not pinned: no command" });

  const runner = tokens[0]!;
  const registry = runnerRegistry(runner);
  if (registry === undefined) return done({ pinned: false, note: "not pinned: only npx and uvx commands are pinned" });

  const found = packageToken(tokens, registry);
  if (found !== undefined && "unvettable" in found) {
    return done({ pinned: false, note: `not pinned: ${found.unvettable}`, unvettable: found.unvettable });
  }
  if (found === undefined) return done({ pinned: false, note: "not pinned: no registry package in the command" });
  viaOption = found.viaOption;
  // `pkg@latest` asks for whatever is current: resolve it, the same as a bare name.
  const pkg = found.value.replace(/@latest$/, "");
  const shown = found.value;

  if (registry === "npm") {
    const split = npmVersionSplit(pkg);
    if (split) {
      if (!EXACT_NPM_VERSION.test(split.version)) {
        const why = "version range is not pinned";
        return done({ pinned: false, note: `not pinned: ${why}`, unvettable: why });
      }
      return done({
        pinned: false, note: `not pinned: ${shown} already names a version`,
        package: { registry: "npm", name: split.name, version: split.version },
      });
    }
  } else {
    if (pkg.includes("==")) {
      const eq = pkg.indexOf("==");
      const name = pkg.slice(0, eq);
      const version = pkg.slice(eq + 2);
      if (!name || !EXACT_PYPI_VERSION.test(version)) {
        const why = "version range is not pinned";
        return done({ pinned: false, note: `not pinned: ${why}`, unvettable: why });
      }
      return done({
        pinned: false, note: `not pinned: ${shown} already names a version`,
        package: { registry: "pypi", name, version },
      });
    }
    if (/[><!~=,*]/.test(pkg)) {
      const why = "version range is not pinned";
      return done({ pinned: false, note: `not pinned: ${why}`, unvettable: why });
    }
  }

  const name = registry === "npm" ? pkg.replace(/@$/, "") : pkg;
  const latest = await latestVersion({ registry, pkg: name, fetch: fetcher, ...(o.signal ? { signal: o.signal } : {}), ...(o.clock ? { clock: o.clock } : {}) });
  if ("error" in latest) return done({ pinned: false, note: `not pinned: ${latest.error}` });

  const pinned = registry === "npm" ? `${name}@${latest.version}` : `${name}==${latest.version}`;
  // `--package=<pkg>` / `--from=<pkg>` carries its flag along; every other form is the token alone.
  const tok = tokens[found.index]!;
  const replacement = tok.startsWith("--package=") ? `--package=${pinned}` : tok.startsWith("--from=") ? `--from=${pinned}` : pinned;
  const argv = tokens.map((t, i) => (i === found.index ? replacement : t));
  return done({
    command: argv.join(" "), pinned: true, note: `pinned to ${pinned} (${registry === "npm" ? "npm" : "PyPI"} latest)`,
    package: { registry, name, version: latest.version },
  }, argv);
}
