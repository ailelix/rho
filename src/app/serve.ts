import { ConfigError } from "../config/error.ts";
import { NoModelError } from "../engine/agent.ts";
import { log } from "../log.ts";
import { DataDirLockedError } from "../store/lock.ts";
import { startGateway, StartupError, type ServeIo } from "./gateway.ts";

const defaultIo = (): ServeIo => ({
  env: process.env,
  exit: (c) => process.exit(c),
  stderr: (l) => process.stderr.write(`${l}\n`),
  signals: true,
  setupLog: true,
  stdoutIsTty: process.stdout.isTTY === true,
  stderrIsTty: process.stderr.isTTY === true,
});

export async function serve(opts: { logLevel?: string }, io: ServeIo = defaultIo()): Promise<void> {
  if (opts.logLevel) log.setLevel(opts.logLevel as Parameters<typeof log.setLevel>[0]);
  let stop: () => Promise<void>;
  try {
    stop = await startGateway({
      ...io,
      ...(opts.logLevel ? { logLevel: opts.logLevel } : {}),
    });
  } catch (e) {
    if (e instanceof ConfigError || e instanceof NoModelError || e instanceof StartupError || e instanceof DataDirLockedError) {
      io.stderr(`rho: ${e.message}`);
      return io.exit(1);
    }
    throw e;
  }
  if (!io.signals) return;
  const onSignal = () => {
    stop().then(
      () => process.exit(0),
      (e) => {
        log.error(`shutdown failed: ${e}`, "serve");
        process.exit(1);
      },
    );
  };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}
