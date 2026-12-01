import { log, type Logger } from "../log.ts";

export interface RestartOptions {
  stopCron: () => Promise<void>;
  drain: () => Promise<void>;
  stopAll: () => Promise<void>;
  releaseLock: () => void;
  exit: (code: number) => never;
  logger?: Logger;
}

/** Drains running work, shuts down services, releases the data-dir lock, spawns a detached replacement, and exits. */
export async function restartServe(o: RestartOptions): Promise<void> {
  (o.logger ?? log).info("restarting rho serve by WebUI request", "serve");
  await o.stopCron();
  await o.drain();
  await o.stopAll();
  o.releaseLock();
  const args = process.argv[1]?.startsWith("/$bunfs/") ? process.argv.slice(2) : process.argv.slice(1);
  const child = Bun.spawn([process.execPath, ...args], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
    detached: true,
  });
  child.unref();
  o.exit(0);
}
