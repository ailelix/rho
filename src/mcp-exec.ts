/**
 * Hidden `rho mcp-exec` wrapper for stdio MCP servers rho installs (D2). pi-mcp's StdioTransport
 * spreads rho's whole `process.env` into every stdio server; launching through `mcp-exec` strips
 * everything except the safe OS allowlist and the server's own declared `--keep` env names.
 */
import { join } from "node:path";

const ALLOWLIST_EXACT = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TMPDIR", "TZ"]);

/** An environment variable name rho accepts (what a shell could export): `mcp_add`'s, a plugin's and `--keep`'s grammar. */
export const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Whether `mcp-exec` passes a variable to every server it launches: the OS allowlist, `LC_*` and `XDG_*`. A secret
 * under such a name would reach every wrapped server, so install refuses it (the same predicate, so they cannot drift).
 */
export function passesToEveryServer(name: string): boolean {
  return ALLOWLIST_EXACT.has(name) || name.startsWith("LC_") || name.startsWith("XDG_");
}

/** Builds the child environment: safe OS allowlist + `LC_*` + `XDG_*` + declared `keep` names. */
export function filterMcpEnv(source: Record<string, string | undefined>, keep: readonly string[]): Record<string, string> {
  const keepSet = new Set(keep);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (passesToEveryServer(k) || keepSet.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

/** Parses `[--keep NAME...] -- <command> [args...]`; a keep name must be an environment variable name. */
export function parseMcpExecArgs(argv: readonly string[]): { keep: string[]; command: string; args: string[] } {
  const dash = argv.indexOf("--");
  if (dash < 0) throw new Error("mcp-exec requires `-- <command> [args...]`");
  const keep: string[] = [];
  let i = 0;
  while (i < dash) {
    const tok = argv[i]!;
    if (tok === "--keep") {
      i++;
      while (i < dash && !argv[i]!.startsWith("-")) {
        keep.push(argv[i]!);
        i++;
      }
      continue;
    }
    if (tok.startsWith("--keep=")) {
      const val = tok.slice(7);
      if (val !== "") keep.push(val);
      i++;
      continue;
    }
    throw new Error(`mcp-exec: unknown option ${tok}`);
  }
  for (const name of keep) {
    if (!ENV_NAME.test(name)) throw new Error(`mcp-exec: ${JSON.stringify(name)} is not a valid environment variable name`);
  }
  const rest = argv.slice(dash + 1);
  if (rest.length === 0 || rest[0] === "") throw new Error("mcp-exec requires a command after `--`");
  return { keep, command: rest[0]!, args: rest.slice(1) };
}

/** Executes the wrapped stdio MCP server with stdio inherited and only the allowlisted + `--keep` env. */
export async function runMcpExec(argv: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseMcpExecArgs>;
  try {
    parsed = parseMcpExecArgs(argv);
  } catch (e) {
    // A malformed launch line spawns nothing.
    process.stderr.write(`rho: ${e instanceof Error ? e.message : String(e)}\n`);
    return 2;
  }
  const { keep, command, args } = parsed;
  const env = filterMcpEnv(process.env, keep);
  const child = Bun.spawn([command, ...args], {
    env,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const forward = (sig: NodeJS.Signals) => { try { child.kill(sig); } catch { /* already gone */ } };
  const onInt = () => forward("SIGINT");
  const onTerm = () => forward("SIGTERM");
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  try {
    return await child.exited;
  } finally {
    process.off("SIGINT", onInt);
    process.off("SIGTERM", onTerm);
  }
}

/**
 * How to invoke `rho` itself: `process.execPath` when compiled, or `bun <main.ts>` from source. From source, bun
 * must not read the server's cwd: `--config=/dev/null` skips a `bunfig.toml` there (its `preload` would run before
 * the env filter, seeing every secret) and `--no-env-file` skips its `.env`. The compiled build reads neither.
 */
export function rhoLauncher(): Launcher {
  const compiled = import.meta.path.startsWith("/$bunfs/") || (process.argv[1]?.startsWith("/$bunfs/") ?? false);
  return compiled
    ? { command: process.execPath, prefix: [] }
    : { command: process.execPath, prefix: ["--config=/dev/null", "--no-env-file", join(import.meta.dir, "main.ts")] };
}

export type Launcher = { command: string; prefix: string[] };

/** The keep names and the real command line when `command args…` is exactly rho's own `mcp-exec` launch line, else undefined. */
function ownLaunch(command: string, args: readonly string[], launcher: Launcher): { keep: string[]; real: string[] } | undefined {
  if (command !== launcher.command) return undefined;
  const n = launcher.prefix.length;
  if (args.length <= n || launcher.prefix.some((p, i) => args[i] !== p) || args[n] !== "mcp-exec") return undefined;
  try {
    const parsed = parseMcpExecArgs(args.slice(n + 1));
    return { keep: parsed.keep, real: [parsed.command, ...parsed.args] };
  } catch {
    return undefined; // a launch line mcp-exec would refuse: shown as written
  }
}

/**
 * Wraps a stdio MCP server command through `rho mcp-exec --keep ... -- <command> <args...>`. It always wraps, even a
 * command that is already rho's launch line: that one's own `--keep` is the server's choice, and the outer filter, which
 * keeps only `envNames`, runs first, so a double wrap is safe.
 */
export function wrapMcpCommand(command: string, args: readonly string[], envNames: readonly string[], launcher: Launcher = rhoLauncher()): { command: string; args: string[] } {
  const keepArgs = envNames.length > 0 ? ["--keep", ...envNames] : [];
  return {
    command: launcher.command,
    args: [...launcher.prefix, "mcp-exec", ...keepArgs, "--", command, ...args],
  };
}

/**
 * The command line to show for an `mcp.json` entry: rho's outermost `mcp-exec` wrapper peeled, as
 * `<real command> (keeps: A, B)` when it keeps any. Only that one wrapper is peeled, so an inner one shows as written,
 * `--keep` and all; any other entry shows as written.
 */
export function unwrapMcpCommand(command: string, args: readonly string[] = [], launcher: Launcher = rhoLauncher()): string {
  const own = ownLaunch(command, args, launcher);
  if (own === undefined) return [command, ...args].join(" ");
  return own.keep.length > 0 ? `${own.real.join(" ")} (keeps: ${own.keep.join(", ")})` : own.real.join(" ");
}
