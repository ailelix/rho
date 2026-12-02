import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export class DataDirLockedError extends Error {}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
};

/**
 * When a process started, in clock ticks since boot (field 22 of /proc/<pid>/stat), or undefined where /proc
 * cannot tell. A PID is reused after its process dies; the pair of PID and start time is not.
 */
export function processStart(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name (field 2) is in parentheses and may hold spaces; the fields after it are plain.
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return fields[19] || undefined;
  } catch {
    return undefined;
  }
}

/**
 * One engine per data directory: `<data_dir>/rho.lock` holds `<who> <pid> <start>`. A lock whose process is gone,
 * or whose PID now belongs to a process that started at another time (the PID was reused after a crash), is
 * replaced; a live one refuses with the holder named. Returns the function that releases it.
 */
export function acquireDataDirLock(dataDir: string, who: "serve" | "tui", pid: number = process.pid): () => void {
  const path = join(dataDir, "rho.lock");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      const start = processStart(pid);
      try { writeSync(fd, start ? `${who} ${pid} ${start}` : `${who} ${pid}`); } finally { closeSync(fd); }
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    const m = /^(serve|tui) (\d+)(?: (\d+))?\s*$/.exec(text);
    const holder = m?.[1];
    const holderPid = m ? Number(m[2]) : 0;
    const holderStart = m?.[3];
    const startNow = holderStart === undefined ? undefined : processStart(holderPid);
    const reused = startNow !== undefined && startNow !== holderStart;
    if (holder && holderPid > 0 && alive(holderPid) && !reused) {
      throw new DataDirLockedError(holder === "tui"
        ? `a private rho tui is running on this data dir (pid ${holderPid})`
        : `rho serve is running on this data dir (pid ${holderPid})`);
    }
    try { unlinkSync(path); } catch { /* raced */ }
  }
  throw new DataDirLockedError("could not take the data dir lock");
}
