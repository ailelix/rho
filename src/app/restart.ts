import { log, type Logger } from "../log.ts";

export interface RestartOptions {
  stopCron: () => Promise<void>;
  drain: () => Promise<void>;
  stopAll: () => Promise<void>;
  releaseLock: () => void;
  exit: (code: number) => never;
  env?: Record<string, string | undefined>;
  logger?: Logger;
}

/** Drains running work, shuts down services, releases the data-dir lock, spawns a replacement (unless RHO_RESTART=exit), and exits. */
export async function restartServe(o: RestartOptions): Promise<void> {
  const exitOnly = (o.env ?? process.env).RHO_RESTART === "exit";
  (o.logger ?? log).info(
    exitOnly ? "restarting rho serve by WebUI request (exiting for supervisor)" : "restarting rho serve by WebUI request",
    "serve",
  );
  await o.stopCron();
  await o.drain();
  await o.stopAll();
  o.releaseLock();
  if (!exitOnly) {
    const args = process.argv[1]?.startsWith("/$bunfs/") ? process.argv.slice(2) : process.argv.slice(1);
    const child = Bun.spawn([process.execPath, ...args], {
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
      detached: true,
    });
    child.unref();
  }
  o.exit(0);
}
