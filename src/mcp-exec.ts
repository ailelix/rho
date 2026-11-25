/**
 * Hidden `rho mcp-exec` wrapper for stdio MCP servers rho installs (D2). pi-mcp's StdioTransport
 * spreads rho's whole `process.env` into every stdio server; launching through `mcp-exec` strips
 * everything except the safe OS allowlist and the server's own declared `--keep` env names.
 */
import { join } from "node:path";

const ALLOWLIST_EXACT = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LANGUAGE", "TERM", "TMPDIR", "TZ"]);

/** Builds the child environment: safe OS allowlist + `LC_*` + `XDG_*` + declared `keep` names. */
export function filterMcpEnv(source: Record<string, string | undefined>, keep: readonly string[]): Record<string, string> {
  const keepSet = new Set(keep);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    if (v === undefined) continue;
    if (ALLOWLIST_EXACT.has(k) || k.startsWith("LC_") || k.startsWith("XDG_") || keepSet.has(k)) {
      out[k] = v;
    }
  }
  return out;
}

/** Parses `[--keep NAME...] -- <command> [args...]`. */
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
  const rest = argv.slice(dash + 1);
  if (rest.length === 0 || rest[0] === "") throw new Error("mcp-exec requires a command after `--`");
  return { keep, command: rest[0]!, args: rest.slice(1) };
}

/** Executes the wrapped stdio MCP server with stdio inherited and only the allowlisted + `--keep` env. */
export async function runMcpExec(argv: readonly string[]): Promise<number> {
  const { keep, command, args } = parseMcpExecArgs(argv);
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

/** How to invoke `rho` itself: `process.execPath` when compiled, or `bun <main.ts>` from source. */
export function rhoLauncher(): { command: string; prefix: string[] } {
  const compiled = import.meta.path.startsWith("/$bunfs/") || (process.argv[1]?.startsWith("/$bunfs/") ?? false);
  return compiled
    ? { command: process.execPath, prefix: [] }
    : { command: process.execPath, prefix: [join(import.meta.dir, "main.ts")] };
}

/** Wraps a stdio MCP server command through `rho mcp-exec --keep ... -- <command> <args...>`. */
export function wrapMcpCommand(command: string, args: readonly string[], envNames: readonly string[]): { command: string; args: string[] } {
  const idx = args.indexOf("mcp-exec");
  if (idx >= 0 && (idx === 0 || (idx === 1 && /(?:^|[\\/])main\.(?:ts|js)$/.test(args[0]!))) && args.includes("--", idx)) {
    return { command, args: [...args] };
  }
  const launcher = rhoLauncher();
  const keepArgs = envNames.length > 0 ? ["--keep", ...envNames] : [];
  return {
    command: launcher.command,
    args: [...launcher.prefix, "mcp-exec", ...keepArgs, "--", command, ...args],
  };
}

/** Recovers the real command line from an `mcp-exec`-wrapped `mcp.json` entry for display. */
export function unwrapMcpCommand(command: string, args: readonly string[] = []): string {
  const idx = args.indexOf("mcp-exec");
  if (idx >= 0 && (idx === 0 || (idx === 1 && /(?:^|[\\/])main\.(?:ts|js)$/.test(args[0]!)))) {
    const dash = args.indexOf("--", idx + 1);
    if (dash >= 0 && dash + 1 < args.length) return args.slice(dash + 1).join(" ");
  }
  return [command, ...args].join(" ");
}
