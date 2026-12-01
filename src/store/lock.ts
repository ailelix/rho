import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export class DataDirLockedError extends Error {}

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code !== "ESRCH"; }
};

/**
 * One engine per data directory: `<data_dir>/rho.lock` holds `<who> <pid>`. A lock whose process is gone is
 * replaced; a live one refuses with the holder named. Returns the function that releases it.
 */
export function acquireDataDirLock(dataDir: string, who: "serve" | "tui", pid: number = process.pid): () => void {
  const path = join(dataDir, "rho.lock");
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try { writeSync(fd, `${who} ${pid}`); } finally { closeSync(fd); }
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    let text = "";
    try { text = readFileSync(path, "utf8"); } catch { continue; }
    const m = /^(serve|tui) (\d+)\s*$/.exec(text);
    const holder = m?.[1];
    const holderPid = m ? Number(m[2]) : 0;
    if (holder && holderPid > 0 && alive(holderPid)) {
      throw new DataDirLockedError(holder === "tui"
        ? `a private rho tui is running on this data dir (pid ${holderPid})`
        : `rho serve is running on this data dir (pid ${holderPid})`);
    }
    try { unlinkSync(path); } catch { /* raced */ }
  }
  throw new DataDirLockedError("could not take the data dir lock");
}
