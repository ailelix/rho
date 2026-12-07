/**
 * Running a job script. A job is a program rho starts as its own user, in the workspace, with a timeout.
 * ADR 0002 applies: the script has every right rho has; approval is not a sandbox.
 */
import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export type JobResult =
  | { kind: "silent" }
  | { kind: "output"; text: string }
  | { kind: "failed"; text: string }
  | { kind: "timeout"; seconds: number };

/** A script's output is posted, so it is bounded: 8 KiB of stdout, 2 KiB of the stderr tail. */
export const STDOUT_MAX = 8 * 1024;
const STDERR_TAIL = 2 * 1024;

const cut = (s: string, max: number): string => {
  if (s.length <= max) return s;
  const suffix = `… (cut after ${max} characters)`;
  return s.slice(0, Math.max(0, max - suffix.length)) + suffix;
};

/** Where a job's script lives: an absolute path as given, or a name under `<dataDir>/cron/scripts`. */
export function resolveScript(script: string, dataDir: string): string {
  if (isAbsolute(script)) return script;
  const base = resolve(dataDir, "cron", "scripts");
  const p = resolve(base, script);
  // A relative name may not climb out of the scripts directory.
  const rel = relative(base, p);
  // An escape attempt is kept as the scripts dir, which then reads "not a file": the message names the directory.
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? resolve(base) : p;
}

/** The script must exist and be a file; anything else is a failure to report, not a throw. */
export function checkScript(path: string): string | undefined {
  if (!existsSync(path)) return `script not found: ${path}`;
  try {
    if (!statSync(path).isFile()) return `not a file: ${path}`;
  } catch (e) {
    return `could not read ${path}: ${(e as Error).message}`;
  }
  return undefined;
}

export interface RunJobOptions {
  /** Already resolved and checked with checkScript. */
  script: string;
  workspace: string;
  timeoutSeconds: number;
  env: Record<string, string | undefined>;
  /** Variable names the script must not see (secrets from .env, provider keys, platform tokens): the same list as the agent's shell. */
  hiddenEnv?: readonly string[] | (() => readonly string[]);
  signal?: AbortSignal;
  /** How much stdout to keep; a job posts it (8 KiB), a watch gate splits it into items (1 MiB). */
  stdoutMax?: number;
  /** Optional text fed to stdin, then closed (used for webhook jobs). */
  stdin?: string;
}

async function writeAndCloseStdin(stdin: import("bun").FileSink, data: string): Promise<void> {
  try {
    await stdin.write(data);
    await stdin.end();
  } catch {
    // Ignore EPIPE when the script exits without reading stdin.
  }
}

/** Settles with `fallback` when `p` has not settled within `ms`. */
function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([p, new Promise<T>((resolve) => { const t = setTimeout(() => resolve(fallback), ms); t.unref?.(); })]);
}

/** Runs the script and classifies its result: empty stdout posts nothing, a failure posts the stderr tail. */
export async function runJob(o: RunJobOptions): Promise<JobResult> {
  const problem = checkScript(o.script);
  if (problem) return { kind: "failed", text: problem };

  const hidden = typeof o.hiddenEnv === "function" ? o.hiddenEnv() : o.hiddenEnv;
  const env = Object.fromEntries(Object.entries(o.env).filter((e): e is [string, string] => e[1] !== undefined && !hidden?.includes(e[0])));
  // `setsid` makes bash a process-group leader, so a timeout can end the whole tree rather than orphan a
  // grandchild that still holds the pipes open.
  const proc = Bun.spawn(["setsid", "bash", o.script], {
    cwd: o.workspace,
    env,
    stdin: o.stdin !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (o.stdin !== undefined && proc.stdin) {
    void writeAndCloseStdin(proc.stdin, o.stdin);
  }

  let timedOut = false;
  const stdouter = new Response(proc.stdout).text();
  const stderrer = new Response(proc.stderr).text();
  /**
   * The script's children inherit the pipes, so killing bash is not enough to end the read: the streams are
   * cancelled too, and a cancelled read yields what arrived rather than hanging on a grandchild.
   */
  const kill = () => {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      // The group is already gone, or setsid is unavailable: fall back to the direct child.
      void proc.kill("SIGKILL");
    }
    // A child that escaped the group still holds the write ends, so the stream reads would wait for EOF
    // forever: cancel them, which resolves as whatever arrived.
    void proc.stdout.cancel().catch(() => {});
    void proc.stderr.cancel().catch(() => {});
  };
  const timer = setTimeout(() => { timedOut = true; kill(); }, o.timeoutSeconds * 1000);
  const onAbort = () => kill();
  o.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const code = await proc.exited;
    /**
     * The timeout is final: the streams are only awaited with a deadline of their own, because an escaped
     * grandchild can hold a pipe open long after bash exited and its result is not worth waiting for.
     */
    const [stdout, stderr] = await withDeadline(
      Promise.all([stdouter.catch(() => ""), stderrer.catch(() => "")]),
      2000,
      ["", ""] as const,
    );
    if (timedOut) return { kind: "timeout", seconds: o.timeoutSeconds };
    if (o.signal?.aborted) return { kind: "failed", text: "the run was stopped" };
    if (code !== 0) {
      const tail = stderr.trim().split("\n").slice(-8).join("\n");
      return { kind: "failed", text: `job exited ${code}${tail ? `:\n${cut(tail, STDERR_TAIL)}` : ""}` };
    }
    const out = stdout.trimEnd();
    if (!out.trim()) return { kind: "silent" };
    return { kind: "output", text: cut(out, o.stdoutMax ?? STDOUT_MAX) };
  } finally {
    clearTimeout(timer);
    o.signal?.removeEventListener("abort", onAbort);
  }
}
