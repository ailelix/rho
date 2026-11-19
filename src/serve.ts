import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { ConfigError, loadConfig, resolveHome } from "./config/load.ts";
import { NoModelError, openAgent } from "./engine/agent.ts";
import { makeImageDescriber } from "./engine/vision.ts";
import { CommandRegistry, v1Commands } from "./gateway/commands.ts";
import type { Platform } from "./gateway/platform.ts";
import { Router } from "./gateway/router.ts";
import { log } from "./log.ts";
import { parseModelRef } from "./models/ref.ts";
import { resolveRoles } from "./models/roles.ts";
import { createModelRuntime, findModel, supportsImages, writeModelsJson } from "./models/runtime.ts";
import { DiscordPlatform } from "./platforms/discord/platform.ts";
import { openDb, PlaceStore } from "./store/db.ts";

export interface ServeIo {
  env: Record<string, string | undefined>;
  exit(code: number): never;
  stderr(line: string): void;
  /** Platform factory, replaceable so tests need not connect to Discord. */
  createPlatform?(a: { discord: NonNullable<ReturnType<typeof loadConfig>["discord"]>; runs: ReturnType<typeof loadConfig>["runs"]; commands: CommandRegistry; inbox: string; isNewPlace(key: string): boolean }): Platform;
  /** Skip the signal handlers (tests). */
  signals?: boolean;
}

const defaultIo = (): ServeIo => ({
  env: process.env,
  exit: (c) => process.exit(c),
  stderr: (l) => process.stderr.write(`${l}\n`),
  signals: true,
});

/** Builds and starts the gateway; throws ConfigError / NoModelError on startup problems. Returns a stop function. */
export async function startGateway(io: ServeIo): Promise<() => Promise<void>> {
  const home = resolveHome(io.env);
  const cfg = loadConfig(home);
  if (!cfg.discord) throw new ConfigError("no platform configured");

  const agentDir = join(home, "agent");
  const sessionDir = join(home, "sessions", "discord");
  const workspace = join(home, "workspace");
  const inbox = join(workspace, "inbox");
  for (const d of [agentDir, sessionDir, inbox]) mkdirSync(d, { recursive: true });
  process.env.TZ = cfg.timezone;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  await writeModelsJson(agentDir, cfg.providers, cfg.models);
  const runtime = await createModelRuntime(agentDir);
  const roles = resolveRoles(cfg.roles);
  for (const [, r] of roles) if (r) for (const ref of [r.primary, ...r.fallback]) findModel(runtime, ref);
  const defaultRole = roles.get("default");
  const compactRole = roles.get("compact");
  const visionRole = roles.get("vision");
  if (!defaultRole || !compactRole || !visionRole) throw new ConfigError("roles.default is required");

  const describeImages = makeImageDescriber(runtime, visionRole.primary);

  const common = { agentDir, workspace, sessionDir, timezone: cfg.timezone, runtime, compactModel: compactRole.primary };
  const probe = await openAgent({ ...common, ephemeral: true, model: defaultRole.primary });
  probe.dispose();

  const db = openDb(join(home, "rho.db"));
  const store = new PlaceStore(db);
  const commands = new CommandRegistry();
  for (const c of v1Commands()) commands.register(c);

  const platformArgs = { discord: cfg.discord, runs: cfg.runs, commands, inbox, isNewPlace: (k: string) => !store.get(k)?.sessionFile };
  const platform: Platform = io.createPlatform
    ? io.createPlatform(platformArgs)
    : new DiscordPlatform(cfg.discord, cfg.runs, commands, inbox, platformArgs.isNewPlace);

  const router = new Router({
    store,
    defaultRole,
    runs: cfg.runs,
    sessions: cfg.sessions,
    commands,
    describeImages,
    agentSeesImages: (agent) => {
      try { return supportsImages(findModel(runtime, parseModelRef(agent.modelRef))); } catch { return false; }
    },
    open: (place, sessionFile, modelOverride, out) =>
      openAgent({
        ...common,
        model: modelOverride ? parseModelRef(modelOverride) : defaultRole.primary,
        sessionFile,
        customTools: platform.messageTools(place, out),
      }),
  });

  await platform.start(router);
  const sweep = setInterval(() => router.sweepIdle(), 60_000);
  log.info(`rho serving from ${home}`, "serve");

  return async () => {
    clearInterval(sweep);
    await router.shutdown();
    await platform.stop();
    db.close();
  };
}

export async function serve(opts: { logLevel?: string }, io: ServeIo = defaultIo()): Promise<void> {
  if (opts.logLevel) log.setLevel(opts.logLevel as Parameters<typeof log.setLevel>[0]);
  let stop: () => Promise<void>;
  try {
    stop = await startGateway(io);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof NoModelError) {
      io.stderr(`rho: ${e.message}`);
      return io.exit(1);
    }
    throw e;
  }
  if (!io.signals) return;
  const onSignal = () => { stop().then(() => process.exit(0), (e) => { log.error(`shutdown failed: ${e}`, "serve"); process.exit(1); }); };
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
}
