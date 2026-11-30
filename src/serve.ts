import type { ImageContent } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { realish, resolveToolPath } from "./approval/call.ts";
import { RoleDecider } from "./approval/decider.ts";
import { isUnlinkedMemoryFile } from "./approval/policy.ts";
import { RuleFile } from "./approval/rules.ts";
import { Approvals } from "./approval/service.ts";
import { ConfigError, findConfigFile, loadConfig, type RhoConfig } from "./config/load.ts";
import { modelProblem, NoModelError, openAgent, setPiAgentDir, type OpenAgentOptions } from "./engine/agent.ts";
import { webFetchTool } from "./search/fetch.ts";
import { webSearchTool } from "./search/search.ts";
import { hiddenEnvNames } from "./engine/shell.ts";
import { loadDotenv } from "./config/load.ts";
import { makeImageDescriber } from "./engine/vision.ts";
import { sessionCommands } from "./gateway/session-commands.ts";
import { CommandRegistry, approvalCommands, helpCommand, v1Commands } from "./gateway/commands.ts";
import { placeId, type Outgoing, type Place, type Platform } from "./gateway/platform.ts";
import { TUI_PLACE } from "./tui/platform.ts";
import { Router, type OpenRequest } from "./gateway/router.ts";
import { log } from "./log.ts";
import { RoleReflector, type Reflector } from "./reflect/reflect.ts";
import { parseModelRef, type ModelRef } from "./models/ref.ts";
import { resolveRoles, type ResolvedRole } from "./models/roles.ts";
import { ModelCatalog } from "./models/catalog.ts";
import { createModelRuntime, findModel, knownProviderIds, supportsImages, writeModelsJson } from "./models/runtime.ts";
import { DiscordPlatform } from "./platforms/discord/platform.ts";
import { acquireDataDirLock } from "./store/lock.ts";
import { GrantStore, MetaStore, openDb, PlanStore, SavedRuleStore, SessionStore, WebSessionStore } from "./store/db.ts";
import { recordUsageEvent, type UsageSink } from "./store/usage.ts";
import { validateWebStartup } from "./web/auth.ts";
import { WEB_PLACE, WebPlatform } from "./web/platform.ts";
import { WebServer } from "./web/server.ts";
import { createSettingsHandler } from "./web/settings.ts";
import { handleUsageApi } from "./web/stats.ts";
import { RoleTitler, type Titler } from "./tui/title.ts";
import { TuiPlatform } from "./tui/platform.ts";
import { Scheduler } from "./cron/scheduler.ts";
import { CronStore } from "./cron/store.ts";
import { cronCommand, cronHistoryTool, cronTools, findEntry } from "./cron/tools.ts";
import { subagentSendTool, subagentTool } from "./engine/subagent.ts";
import { writtenEnvNames } from "./install/tools.ts";
import { installedMcp } from "./install/inventory.ts";
import { installWiring } from "./install/wiring.ts";
import { planSlot, updatePlanTool } from "./engine/plan.ts";
import { ensureFiles, memoryPaths } from "./memory/files.ts";
import { createSnapshots } from "./memory/snapshot.ts";
import { memoryStatusTool, recallTool } from "./memory/tools.ts";
import { memoryCapDenial } from "./memory/guard.ts";
import { soulWarning } from "./engine/soul.ts";
import { collectUpkeepMaterial, ensureUpkeepEntry, UPKEEP_PROMPT } from "./memory/upkeep.ts";
import { UPKEEP_MANUAL_LAST_KEY, UPKEEP_MANUAL_SUCCESS_KEY } from "./web/settings2.ts";

/** A startup failure that is not a config problem (for example a platform refusing to connect). */
export class StartupError extends Error {}

export interface ServeIo {
  /** The environment config lookup, .env loading and config parsing use; process.env outside tests. */
  env: Record<string, string | undefined>;
  exit(code: number): never;
  stderr(line: string): void;
  /** Platform factory, replaceable so tests need not connect to Discord. */
  createPlatform?(a: { discord: NonNullable<ReturnType<typeof loadConfig>["discord"]> | undefined; runs: ReturnType<typeof loadConfig>["runs"]; commands: CommandRegistry; inbox: string; isNewPlace(key: string): boolean }): Platform;
  /** Build only the platform the factory makes, and run no cron: `rho tui`'s private engine is this terminal's agent alone. */
  noPlatforms?: boolean;
  /** Skip the tui socket: the private engine talks to its renderer in-process. */
  noTuiSocket?: boolean;
  /** Skip starting the WebUI HTTP server (used by tests when needed). */
  noWeb?: boolean;
  /** Skip the signal handlers (tests). */
  signals?: boolean;
}

const defaultIo = (): ServeIo => ({
  env: process.env,
  exit: (c) => process.exit(c),
  stderr: (l) => process.stderr.write(`${l}\n`),
  signals: true,
});

/** The vision role's image describer; a text-only vision model only disables image description (with a warning), it does not block startup. */
export function visionDescriber(
  runtime: ModelRuntime,
  refOrRole: ModelRef | Pick<ResolvedRole, "primary" | "fallback">,
  onUsage?: UsageSink,
): (images: ImageContent[], o?: { sessionId?: string }) => Promise<string> {
  try {
    return makeImageDescriber(runtime, refOrRole, undefined, undefined, onUsage);
  } catch (e) {
    if (!(e instanceof ConfigError) || !/cannot see images/.test(e.message)) throw e;
    log.warn(`${e.message}; image description disabled`, "serve");
    return () => Promise.reject(new Error("no image-capable vision model"));
  }
}

/** Builds and starts the gateway; throws ConfigError / NoModelError on startup problems. Returns a stop function. */
export async function startGateway(io: ServeIo): Promise<() => Promise<void>> {
  const cfg = loadConfig(findConfigFile(io.env, process.execPath), io.env);
  const webOn = cfg.web.enabled && !io.noPlatforms && !io.noWeb;
  // serve is the gateway for Discord or WebUI; the private `rho tui` engine supplies its own platform instead.
  if (!cfg.discord && !webOn && !io.createPlatform && !io.noTuiSocket) throw new ConfigError("no platform configured");
  // Discord starts only when no platform is supplied (the private `rho tui` engine supplies its own), so only then
  // is its token needed.
  if (cfg.discord && !cfg.discord.token && !io.createPlatform) throw new ConfigError(`${cfg.discord.tokenEnv} is not set (discord.token_env)`);
  if (webOn) validateWebStartup(cfg.web, log);
  // One engine per data dir: the lock is taken before anything else touches it and released on every way out.
  mkdirSync(cfg.paths.dataDir, { recursive: true });
  const release = acquireDataDirLock(cfg.paths.dataDir, io.noPlatforms ? "tui" : "serve");
  let stop: () => Promise<void>;
  try {
    stop = await buildGateway(io, cfg, release);
  } catch (e) {
    release();
    throw e;
  }
  return async () => {
    try { await stop(); } finally { release(); }
  };
}

/** What the Router's wiring is made of: the gateway's pieces, so a test can build the same Router with fakes. */
export interface RouterDeps {
  cfg: ReturnType<typeof loadConfig>;
  runtime: ModelRuntime;
  envFile: string;
  store: SessionStore;
  plans: PlanStore;
  commands: CommandRegistry;
  roles: ReturnType<typeof resolveRoles>;
  defaultRole: ResolvedRole;
  reflector: Reflector | undefined;
  titler?: Titler;
  /** The real service: the Router begins each run on it and answers its prompts, and every session's tool hook asks it. */
  approvals: Approvals;
  describeImages: (images: ImageContent[], o?: { sessionId?: string }) => Promise<string>;
  /** Replaceable so a test need not open pi. */
  openAgent: typeof openAgent;
  /** The openAgent common options, computed per open so hidden env names stay fresh. */
  common(): Pick<OpenAgentOptions, "agentDir" | "envFile" | "workspace" | "timezone" | "runtime" | "compactModel" | "hiddenEnv">;
  sessionDirFor(platform: string): string;
  toolsFor(place: Place, out: Outgoing): ToolDefinition[];
  cronOn: boolean;
  cronCtx: Omit<Parameters<typeof cronTools>[0], "ownPlace">;
  cronStore: CronStore;
  memPaths: ReturnType<typeof memoryPaths>;
  memLimits: { memoryBytes: number; userBytes: number };
  snapshotFor(r: OpenRequest): ReturnType<typeof createSnapshots>;
  dataDir: string;
  workspace: string;
  home: string;
  /** A session's install tools, built when it opens; they ask and vet through that session. */
  installToolsFor(r: OpenRequest): ToolDefinition[];
  outgoingFor(placeId: string): Outgoing | undefined;
  configuredMcpNames?: () => string[];
  recordUsage?: UsageSink;
  /** The providers' model lists, for the model pickers. */
  catalog?: ModelCatalog;
}

/** Web tools for every non-vetting session: `web_fetch` is always registered, `web_search` only when `[search]` is not off. */
export function searchToolsFor(search?: RhoConfig["search"]): ToolDefinition[] {
  return !search || search.provider === "off"
    ? [webFetchTool()]
    : [webSearchTool(search), webFetchTool()];
}

/** The Router with serve's wiring. */
export function buildRouter(d: RouterDeps): Router {
  const {
    cfg, runtime, envFile, store, plans, commands, roles, defaultRole, reflector, titler, approvals, describeImages,
    openAgent, common: commonAt, sessionDirFor, toolsFor, cronOn, cronCtx, cronStore, memPaths, memLimits, snapshotFor,
    dataDir, workspace, home, outgoingFor,
  } = d;
  const openCommon = commonAt;
  const searchTools = searchToolsFor(cfg.search);
  const usageFor = (r: OpenRequest): Partial<Pick<OpenAgentOptions, "usage">> =>
    d.recordUsage && r.usageContext ? { usage: { context: r.usageContext, record: d.recordUsage } } : {};
  const router: Router = new Router({
    ...(reflector
      ? {
        reflect: {
          reflector,
          maxChars: cfg.reflect.maxChars,
          withheld: cfg.reflect.withheldResults,
          revise: async (agent, view, verdict) => {
            // The Router only calls this for a concern or a blocker.
            const note = verdict.kind === "concern" || verdict.kind === "blocker" ? verdict.note : "";
            const kind = verdict.kind === "blocker" ? "BLOCKER" : "CONCERN";
            const text = `Your reply was reviewed and held back for this reason: ${kind} — ${note}\n\nWhat the owner asked: ${view.ownerText}\n\nRevise your reply so it is accurate and still answers them. Post the revised reply only.`;
            const r = await agent.prompt(text);
            const last = [...r.assistantMessages].reverse().find((m) => m.role === "assistant");
            const content = last?.content;
            if (typeof content === "string") return content.trim() || undefined;
            if (!Array.isArray(content)) return undefined;
            const joined = content.filter((p): p is { type: "text"; text: string } => (p as { type?: string }).type === "text").map((p) => p.text).join("\n").trim();
            return joined || undefined;
          },
        },
      }
      : {}),
    store,
    ...(d.configuredMcpNames ? { configuredMcpNames: d.configuredMcpNames } : {}),
    ...(titler ? { titler } : {}),
    defaultRole,
    roles,
    plans,
    runs: cfg.runs,
    sessions: cfg.sessions,
    commands,
    approvals,
    describeImages,
    agentSeesImages: (agent) => {
      try { return supportsImages(findModel(runtime, parseModelRef(agent.modelRef))); } catch { return false; }
    },
    contextWindow: (ref) => {
      try { return findModel(runtime, parseModelRef(ref)).contextWindow; } catch { return null; }
    },
    checkModel: (arg) => modelProblem(runtime, parseModelRef(arg), envFile),
    ...(d.catalog ? { models: (o) => d.catalog!.fresh(o) } : {}),
    open: (r) => {
      const snap = cfg.memory.enabled ? snapshotFor(r) : undefined;
      if (r.upkeep) {
        const memList = Object.values(memPaths);
        return openAgent({
          ...openCommon(),
          ...usageFor(r),
          sessionDir: sessionDirFor(r.platform),
          model: r.model,
          ephemeral: true,
          upkeep: true,
          customTools: snap ? [memoryStatusTool(snap, { paths: memPaths, limits: memLimits })] : [],
          approval: {
            check: async (call, o) => {
              if (call.tool === "write" || call.tool === "edit") {
                const capDenied = memoryCapDenial(call, { paths: memPaths, limits: memLimits, workspace, home });
                if (capDenied) return capDenied;
                const raw = typeof call.input.path === "string" ? call.input.path : "";
                const resolved = raw ? resolveToolPath(raw, { workspace, home }) : "";
                if (!resolved || !isUnlinkedMemoryFile(resolved, realish(resolved), memList)) {
                  return { allow: false, why: "upkeep may only write MEMORY.md or USER.md", endRun: false };
                }
                return approvals.check(r.approvalKey, call, o);
              }
              if (call.tool === "read" || call.tool === "memory_status") {
                return approvals.check(r.approvalKey, call, o);
              }
              return { allow: false, why: `${call.tool} is not an upkeep tool`, endRun: false };
            },
          },
          ...(snap ? { memory: { snap, idleRefreshMinutes: cfg.memory.idleRefreshMinutes } } : {}),
        });
      }
      return openAgent({
        ...openCommon(),
        ...usageFor(r),
        sessionDir: sessionDirFor(r.platform),
        model: r.model,
        sessionFile: r.file,
        ephemeral: !r.persist,
        // Main, detached and cron sessions carry the owner's SOUL.md; subagents and upkeep open elsewhere, without it.
        soul: true,
        customTools: [
          ...toolsFor(r.place(), r.sink),
          ...(cronOn
            ? [...cronTools({ ...cronCtx, ownPlace: r.place }), cronHistoryTool(cronStore)]
            : []),
          ...(snap
            ? [recallTool({ root: dataDir }), memoryStatusTool(snap, { paths: memPaths, limits: memLimits })]
            : []),
          updatePlanTool(planSlot(plans, r.sessionId, r.persist)),
          ...searchTools,
          ...d.installToolsFor(r),
          subagentTool({
            run: (task, role, background) => router.spawnSubagent(router.sessionState(r.sessionId), task, role, background),
            roleChoices: () => [...roles].filter(([, v]) => v).map(([name, v]) => ({ name, model: `${v!.primary.provider}/${v!.primary.model}` })),
          }),
          subagentSendTool({
            send: (id, message, background) => router.sendToSubagent(router.sessionState(r.sessionId), id, message, background),
          }),
        ],
        liveSubagents: () => router.subagentInfos(r.sessionId),
        approval: {
          check: async (call, o) => {
            // The memory cap is checked before approval: a write that cannot fit is refused, not debated.
            const denied = cfg.memory.enabled ? memoryCapDenial(call, { paths: memPaths, limits: memLimits, workspace, home }) : undefined;
            return denied ?? approvals.check(r.approvalKey, call, o);
          },
        },
        ...(snap
          ? {
            memory: {
              snap,
              idleRefreshMinutes: cfg.memory.idleRefreshMinutes,
              ...(cfg.memory.nudgeEveryTurns || cfg.memory.nudgeEveryMinutes
                ? { nudge: { everyTurns: cfg.memory.nudgeEveryTurns, everyMinutes: cfg.memory.nudgeEveryMinutes } }
                : {}),
            },
          }
          : {}),
      });
    },
    // Detached sessions and moves post to a place no message came from: the TUI has its own platform, the rest is Discord's.
    openSubagent: (r, _parent, sub) => {
      // Install subagent reads files an outsider wrote: confined readers, stage, and web search/fetch only.
      if (sub?.install) {
        return openAgent({
          ...openCommon(),
          ...usageFor(r),
          sessionDir: sessionDirFor(r.platform),
          model: r.model,
          ephemeral: true,
          approval: { check: (call, o) => approvals.check(r.approvalKey, call, o) },
          subagent: true,
          install: sub.install,
        });
      }
      const snap = cfg.memory.enabled ? snapshotFor(r) : undefined;
      // A subagent gets the parent's tools minus the subagent tool (no nesting), the platform's message tools and
      // the install tools (it cannot install); its plan lives in memory only, as long as it does.
      return openAgent({
        ...openCommon(),
        ...usageFor(r),
        sessionDir: sessionDirFor(r.platform),
        model: r.model,
        ephemeral: true,
        customTools: [
          ...(cronOn
            ? [...cronTools({ ...cronCtx, ownPlace: r.place }), cronHistoryTool(cronStore)]
            : []),
          ...(snap
            ? [recallTool({ root: dataDir }), memoryStatusTool(snap, { paths: memPaths, limits: memLimits })]
            : []),
          updatePlanTool(planSlot(plans, r.sessionId, false)),
          ...searchTools,
        ],
        approval: {
          check: async (call, o) => {
            const denied = cfg.memory.enabled ? memoryCapDenial(call, { paths: memPaths, limits: memLimits, workspace, home }) : undefined;
            return denied ?? approvals.check(r.approvalKey, call, o);
          },
        },
        ...(snap ? { memory: { snap, idleRefreshMinutes: cfg.memory.idleRefreshMinutes } } : {}),
        subagent: true,
      });
    },
    // Detached sessions and moves post to a place no message came from: the TUI has its own platform, the rest is Discord's.
    outgoingFor,
  });
  return router;
}

async function buildGateway(io: ServeIo, cfg: ReturnType<typeof loadConfig>, releaseLock?: () => void): Promise<() => Promise<void>> {
  const { dataDir, workDir } = cfg.paths;

  // The data dir holds rho.db, which records the rules rho saved; a bad rules.toml still stops serve before anything is connected.
  const db = openDb(join(dataDir, "rho.db"));
  const rulesFile = join(cfg.paths.configDir, "rules.toml");
  const ruleFile = new RuleFile(rulesFile, log, new SavedRuleStore(db));
  try {
    ruleFile.load();
  } catch (e) {
    db.close();
    throw e;
  }

  const agentDir = join(dataDir, "agent");
  // SOUL.md over its cap (or unreadable) is not loaded; say so once, at startup, where the owner looks.
  const soulProblem = soulWarning(agentDir);
  if (soulProblem) log.warn(soulProblem, "serve");
  /** Each platform keeps its sessions in its own directory; a place's platform decides which. */
  const sessionDirFor = (platform: string) => {
    const d = join(dataDir, "sessions", platform);
    mkdirSync(d, { recursive: true });
    return d;
  };
  const workspace = workDir;
  const inbox = join(workspace, "inbox");
  for (const d of [agentDir, inbox]) mkdirSync(d, { recursive: true });
  process.env.TZ = cfg.timezone;
  setPiAgentDir(agentDir);

  await writeModelsJson(agentDir, cfg.providers, cfg.models);
  const runtime = await createModelRuntime(agentDir);
  // Every model the configured providers serve, for /model and the pickers; fetched in the background from here.
  const catalog = new ModelCatalog({
    runtime,
    providers: cfg.providers,
    agentDir,
    builtinIds: await knownProviderIds(agentDir),
    rewriteModelsJson: () => writeModelsJson(agentDir, cfg.providers, cfg.models),
  });
  void catalog.refresh().catch(() => {});
  const roles = resolveRoles(cfg.roles);
  for (const [name, r] of roles) {
    if (!r) continue;
    for (const ref of [r.primary, ...r.fallback]) {
      try { findModel(runtime, ref); } catch (e) { throw new ConfigError(`roles.${name}: ${(e as Error).message}`); }
    }
    for (const ref of r.fallback) {
      if (!runtime.getProviderAuthStatus(ref.provider).configured)
        log.warn(`roles.${name}: fallback ${ref.provider}/${ref.model} has no credentials for provider ${ref.provider}; it will be skipped`, "serve");
    }
  }
  const defaultRole = roles.get("default");
  const compactRole = roles.get("compact");
  const visionRole = roles.get("vision");
  const cronRole = roles.get("cron");
  if (!defaultRole || !compactRole || !visionRole || !cronRole) throw new ConfigError("roles.default is required");

  const recordUsage: UsageSink = (ev) => recordUsageEvent(db, ev);
  const describeImages = visionDescriber(runtime, visionRole, recordUsage);

  const envFile = join(cfg.paths.configDir, ".env");
  // Hidden names are computed per open: a secret written by an install after startup joins them at
  // the next session open, not only after a restart.
  // The hidden names are read at each spawn and each job start: a secret installed after a session (or
  // rho itself) started is in .env by then, and the agent's shell must not see it.
  const hiddenEnv = () => {
    const fresh = loadDotenv(envFile, {});
    return hiddenEnvNames({ ...cfg, dotenvNames: [...new Set([...cfg.dotenvNames, ...fresh, ...writtenEnvNames()])] }, runtime);
  };
  const openCommon = () => ({ agentDir, envFile, workspace, timezone: cfg.timezone, runtime, compactModel: compactRole.primary, hiddenEnv });
  const common = openCommon();
  // The startup probe runs no tools, but it is a session like any other: it gets a hook that denies every call.
  const denyAll = { check: async () => ({ allow: false as const, why: "this session runs no tools", endRun: true }) };
  const probe = await openAgent({ ...common, sessionDir: sessionDirFor("probe"), ephemeral: true, model: defaultRole.primary, approval: denyAll, noMcp: true });
  await probe.dispose();

  const store = new SessionStore(db);
  const plans = new PlanStore(db);
  const cronStore = new CronStore(db);
  const metaStore = new MetaStore(db);
  const webSessions = new WebSessionStore(db);
  webSessions.prune();
  const home = io.env.HOME ?? homedir();
  // The variables that name rho's roots, as the owner set them in rho's own process (an unset one stays unknown).
  const ownerVars: Record<string, string> = {};
  for (const n of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "RHO_CONFIG"]) if (io.env[n]) ownerVars[n] = io.env[n]!;
  const approvals = new Approvals({
    config: cfg.approval,
    ruleFile,
    grants: new GrantStore(db),
    decider: new RoleDecider(runtime, roles.get("approval")!, undefined, undefined, undefined, recordUsage),
    workspace,
    home,
    protectedFiles: [cfg.paths.configFile, envFile, rulesFile],
    rhoPid: process.pid,
    ownerVars,
    cronHasPreGrants: (id) => (findEntry(cronStore, id)?.preGrants.length ?? 0) > 0,
    installPaths: { agentDir, dataDir },
  });
  log.info(`approval mode ${cfg.approval.mode}`, "serve");
  const commands = new CommandRegistry();
  for (const c of v1Commands({ models: catalog })) commands.register(c);
  for (const c of sessionCommands()) commands.register(c);
  for (const c of approvalCommands()) commands.register(c);
  // The install commands share the tools' paths; both arrive below with the Router.
  // (Registered after the Router is built, below, alongside /cron.)

  // Memory: two files rho maintains, read once per session and injected as a prompt section.
  const memPaths = memoryPaths(agentDir);
  const memLimits = { memoryBytes: cfg.memory.memoryBytes, userBytes: cfg.memory.userBytes };
  // One snapshot per session: a refresh in one session must not change what another mid-session one sees. A cron
  // task's session is opened once, so its snapshot is not kept.
  const memSnaps = new Map<string, ReturnType<typeof createSnapshots>>();
  const snapshotFor = (r: OpenRequest) => {
    let snap = memSnaps.get(r.sessionId);
    if (!snap) {
      snap = createSnapshots({ paths: memPaths, limits: memLimits });
      if (r.persist) memSnaps.set(r.sessionId, snap);
    }
    return snap;
  };
  if (cfg.memory.enabled) ensureFiles(memPaths);

  const cronScheduler: { current?: Scheduler } = {};
  const cronCtx = {
    store: cronStore,
    timeZone: cfg.timezone,
    timeoutSeconds: cfg.cron.jobTimeoutSeconds,
    now: () => new Date(),
    scheduler: { nudge: () => cronScheduler.current?.nudge() },
  };
  // The private engine is one terminal's agent: no scheduler to fire entries whose output it cannot post,
  // and no cron tools or /cron to create entries nothing would run (spec: "with only the TUI platform and without cron").
  const cronOn = cfg.cron.enabled && !io.noPlatforms;
  if (cronOn) commands.register(cronCommand(cronCtx));
  commands.register(helpCommand(commands));

  const isNewPlace = (k: string) => !store.attached(k)?.file;
  const platformArgs = { discord: cfg.discord, runs: cfg.runs, commands, inbox, isNewPlace };
  const discord: Platform | undefined = io.createPlatform
    ? io.createPlatform(platformArgs)
    : cfg.discord?.token
      ? new DiscordPlatform({ ...cfg.discord, token: cfg.discord.token }, cfg.runs, commands, inbox, isNewPlace, cronStore, cfg.approval.timeoutSeconds * 1000)
      : undefined;
  // The TUI is optional: a terminal that cannot be reached must not stop the gateway from serving Discord.
  const tui = io.noTuiSocket ? undefined : new TuiPlatform({
    path: join(dataDir, "rho.sock"), runs: cfg.runs, commands, workspace,
    secretTimeoutMs: cfg.approval.timeoutSeconds * 1000,
  });
  const webOn = cfg.web.enabled && !io.noPlatforms && !io.noWeb;
  const webPlatform = webOn
    ? new WebPlatform({
        workspace,
        inbox,
        commands,
        listSessions: (k) => router.sessionList(k),
        cleanupProgress: cfg.runs.cleanupProgress,
        secretTimeoutMs: cfg.approval.timeoutSeconds * 1000,
      })
    : undefined;
  /** The platform a place lives on: the TUI and Web have their own, everything else is Discord's. */
  const platformFor = (place: Place): Platform | undefined =>
    place.platform === "tui" ? (tui ?? discord) : place.platform === "web" ? webPlatform : discord;
  /** The tools the agent gets in a place depend on the platform it lives on. */
  const toolsFor = (place: Place, out: Outgoing): import("@earendil-works/pi-coding-agent").ToolDefinition[] =>
    platformFor(place)?.messageTools(place, out) ?? [];

  // Reflect is off unless the role is set: no second model, no extra latency.
  const reflectRole = roles.get("reflect");
  const reflector = reflectRole ? new RoleReflector(runtime, reflectRole.primary, undefined, cfg.reflect.timeoutSeconds * 1000, undefined, recordUsage) : undefined;
  const titleRole = roles.get("title");
  const router = buildRouter({
    cfg, runtime, envFile, store, plans, commands, roles, defaultRole, reflector, approvals,
    ...(titleRole ? { titler: new RoleTitler(runtime, titleRole.primary, undefined, undefined, recordUsage) } : {}),
    describeImages, openAgent, common: openCommon, sessionDirFor, toolsFor, cronOn, cronCtx, cronStore,
    memPaths, memLimits, snapshotFor, dataDir, workspace, home,
    installToolsFor: (r) => install.toolsFor(r),
    outgoingFor: (id) =>
      (id.startsWith("tui:") ? (tui ?? discord) : id.startsWith("web:") ? webPlatform : discord)?.outgoing(id),
    configuredMcpNames: () => installedMcp(agentDir).map((m) => m.name),
    recordUsage,
    catalog,
  });

  const searchTools = searchToolsFor(cfg.search);
  const install = installWiring({
    agentDir, dataDir, configDir: cfg.paths.configDir, localRoots: [workspace], searchTools, approvals,
    reservedEnv: hiddenEnv,
    router: () => router,
  });
  for (const c of install.commands()) commands.register(c);

  const runUpkeepTask = async (o: {
    since: Date;
    body?: string;
    preGrants?: string[];
    roleName?: string;
    cronEntryId?: string;
  }): Promise<string | { skipped: string }> => {
    const mat = collectUpkeepMaterial({ root: dataDir, since: o.since });
    if (mat.messageCount === 0) return { skipped: "no new messages since last upkeep" };
    const roleName = o.roleName ?? "memory";
    const role = roles.get(roleName) ?? roles.get("memory") ?? cronRole;
    return router.unattended(TUI_PLACE, `${o.body ?? UPKEEP_PROMPT}\n\n${mat.text}`, o.preGrants ?? [], role, {
      upkeep: true,
      ...(o.cronEntryId ? { cronEntryId: o.cronEntryId } : {}),
      roleName,
    });
  };

  let stopAll: (() => Promise<void>) | undefined;
  const settingsHandler = webPlatform
    ? createSettingsHandler({
        configFile: cfg.paths.configFile,
        envFile,
        agentDir,
        runtime,
        catalog,
        env: io.env,
        settings2: {
          dataDir,
          workspace,
          cronStore,
          metaStore,
          get scheduler() {
            return cronScheduler.current;
          },
          timeZone: cfg.timezone,
          cronTimeoutSeconds: cfg.cron.jobTimeoutSeconds,
          memPaths,
          memLimits,
          ruleFile,
          rulesPath: rulesFile,
          runInstall: (request, callbacks, signal) => install.runWeb(request, WEB_PLACE, callbacks, signal),
          runUpkeepNow: async () => {
            const upkeep = cronStore.list().find((e) => e.upkeep);
            if (upkeep && cronScheduler.current) {
              const res = cronScheduler.current.runNow(upkeep.id);
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            const lastManualSuccess = Number(metaStore.get(UPKEEP_MANUAL_SUCCESS_KEY) ?? "0");
            const since = lastManualSuccess > 0 ? new Date(lastManualSuccess) : new Date(Date.now() - 24 * 60 * 60_000);
            const at = Date.now();
            try {
              const outcome = await runUpkeepTask({ since });
              const skipped = typeof outcome === "object" && outcome !== null && "skipped" in outcome;
              const status = skipped ? "skipped" : "done";
              const output = skipped ? outcome.skipped : String(outcome);
              metaStore.set(UPKEEP_MANUAL_LAST_KEY, JSON.stringify({ id: "manual", at, status, output }));
              if (!skipped) metaStore.set(UPKEEP_MANUAL_SUCCESS_KEY, String(at));
              return outcome;
            } catch (err) {
              const output = err instanceof Error ? err.message : String(err);
              metaStore.set(UPKEEP_MANUAL_LAST_KEY, JSON.stringify({ id: "manual", at, status: "failed", output }));
              throw err;
            }
          },
          refreshLive: () => router.refresh(WEB_PLACE),
        },
        onRestart: async () => {
          log.info("restarting rho serve by WebUI request", "serve");
          await cronScheduler.current?.stop();
          await router.drain();
          await stopAll?.();
          releaseLock?.();
          const args = process.argv[1]?.startsWith("/$bunfs/") ? process.argv.slice(2) : process.argv.slice(1);
          const child = Bun.spawn([process.execPath, ...args], {
            stdin: "ignore",
            stdout: "inherit",
            stderr: "inherit",
            detached: true,
          });
          child.unref();
          io.exit(0);
        },
      })
    : undefined;

  const webServer = webPlatform
    ? new WebServer({
        web: cfg.web,
        sessions: webSessions,
        ws: webPlatform.wsHandlers,
        onApi: async (ctx) =>
          (await webPlatform.handleApi(ctx)) ??
          handleUsageApi(ctx, db, cfg.timezone) ??
          (await settingsHandler?.(ctx)),
      })
    : undefined;

  // The TUI is bound first and only warns: a terminal that cannot be reached must not stop Discord.
  await tui?.start(router).catch((e) => log.warn(`the tui socket is not available: ${(e as Error).message}`, "serve"));
  try {
    await webPlatform?.start(router);
    webServer?.start();
    await discord?.start(router);
  } catch (e) {
    await router.shutdown().catch(() => {});
    await webPlatform?.stop().catch(() => {});
    await webServer?.stop().catch(() => {});
    await discord?.stop().catch(() => {});
    await tui?.stop().catch(() => {});
    db.close();
    await runtime.settleCredentialWrites().catch(() => {});
    throw new StartupError(`${discord?.name ?? "the platform"} failed to start: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Cron: a task runs through the same Router, unattended; a job runs a script. Its output is posted by the
  // platform, never sent into a session by itself.
  const scheduler = cronOn
    ? new Scheduler({
      store: cronStore,
      // Cron output goes to the platform that place lives on, not always Discord.
      target: {
        post: async (place, text, triggerId) => {
          void triggerId;
          const parsed = /^([a-z]+):(.+)$/.exec(place);
          if (!parsed) return [];
          const platform = platformFor({ platform: parsed[1]!, key: parsed[2]!, title: parsed[2]! });
          if (!platform?.post) {
            log.warn(`cron output for ${place}: that platform has no way to post there`, "cron");
            return [];
          }
          return platform.post(place, text);
        },
      },
      runTask: async (entry, trigger) => {
        if (entry.upkeep) {
          const since = cronStore.lastSuccess(entry.id) ?? new Date(trigger.at.getTime() - 24 * 60 * 60_000);
          return runUpkeepTask({
            since,
            body: entry.body,
            preGrants: entry.preGrants,
            roleName: entry.role ?? "memory",
            cronEntryId: entry.id,
          });
        }
        const parsed = /^([a-z]+):(.+)$/.exec(entry.place);
        if (!parsed) throw new Error(`cron entry ${entry.id}: ${entry.place} is not a place`);
        const p: Place = { platform: parsed[1]!, key: parsed[2]!, title: parsed[2]! };
        // A task trigger runs on the entry's role (defaulting to `cron`), with its fallback chain.
        const role = (entry.role ? roles.get(entry.role) : undefined) ?? cronRole;
        return router.unattended(p, entry.body, entry.preGrants, role, {
          cronEntryId: entry.id,
          roleName: entry.role ?? "cron",
        });
      },
      dataDir,
      workspace,
      timeZone: cfg.timezone,
      everyMs: cfg.cron.tickSeconds * 1000,
      env: io.env,
      hiddenEnv: openCommon().hiddenEnv,
    })
    : undefined;
  cronScheduler.current = scheduler;
  if (cfg.memory.enabled && cronOn) {
    ensureUpkeepEntry(cronStore, metaStore, { now: new Date(), timeZone: cfg.timezone, timeoutSeconds: cfg.cron.jobTimeoutSeconds });
  }
  scheduler?.start();
  const sweep = setInterval(() => { router.sweepIdle().catch((e) => log.error(`idle sweep failed: ${e}`, "serve")); }, 60_000);
  log.info(`rho serving from ${cfg.paths.configFile} (data ${dataDir}, work ${workDir})`, "serve");

  stopAll = async () => {
    clearInterval(sweep);
    await scheduler?.stop();
    await router.shutdown();
    await webPlatform?.stop().catch(() => {});
    await webServer?.stop().catch(() => {});
    await discord?.stop();
    await tui?.stop().catch((e) => log.warn(`could not close the tui socket: ${(e as Error).message}`, "serve"));
    db.close();
    // An OAuth refresh may already have spent its single-use refresh token; exiting before the new one is saved loses the login.
    await runtime.settleCredentialWrites();
  };
  return stopAll;
}

export async function serve(opts: { logLevel?: string }, io: ServeIo = defaultIo()): Promise<void> {
  if (opts.logLevel) log.setLevel(opts.logLevel as Parameters<typeof log.setLevel>[0]);
  let stop: () => Promise<void>;
  try {
    stop = await startGateway(io);
  } catch (e) {
    if (e instanceof ConfigError || e instanceof NoModelError || e instanceof StartupError) {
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
