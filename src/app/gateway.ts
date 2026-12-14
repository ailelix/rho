import type { ImageContent } from "@earendil-works/pi-ai";
import type { ModelRuntime, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { mkdirSync } from "node:fs";
import { AcpAgent } from "../acp/client.ts";
import { A2aPlatform } from "../platforms/a2a/platform.ts";
import { a2aToolsFor } from "../a2a/tool.ts";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { realish, resolveToolPath } from "../approval/call.ts";
import { RoleDecider } from "../approval/decider.ts";
import { DecisionDecider } from "../approval/decision-decider.ts";
import { isUnlinkedMemoryFile } from "../approval/policy.ts";
import { RuleFile } from "../approval/rules.ts";
import { Approvals } from "../approval/service.ts";
import { UndoStore } from "../undo/store.ts";
import { ConfigError, findConfigFile, loadConfig, loadDotenv, type RhoConfig } from "../config/load.ts";
import { hasEnabledPlatform, type PlatformsConfig } from "../config/platforms.ts";
import { Scheduler } from "../cron/scheduler.ts";
import { webhookHandler } from "../cron/webhook.ts";
import { CronStore, entryName, type CronEntry } from "../cron/store.ts";
import { WatchStore } from "../cron/watch/store.ts";
import { gateProblem, runGate } from "../cron/watch/gate.ts";
import { triageItems } from "../cron/watch/triage.ts";
import { watchHistoryTool } from "../cron/watch/history.ts";
import { cronCommand, cronHistoryTool, cronTools, findEntry } from "../cron/tools.ts";
import { ensureUpkeepEntry } from "../cron/upkeep-entry.ts";
import { cronTarget, cronTaskRunner } from "../cron/wiring.ts";
import { modelProblem, openAgent, setPiAgentDir, type OpenAgentOptions } from "../engine/agent.ts";
import { planSlot, updatePlanTool } from "../engine/plan.ts";
import { hiddenEnvNames } from "../engine/shell.ts";
import { soulWarning } from "../engine/soul.ts";
import { subagentSendTool, subagentTool } from "../engine/subagent.ts";
import { makeImageDescriber } from "../engine/vision.ts";
import { CommandRegistry, approvalCommands, coreCommands, helpCommand, undoCommands } from "../gateway/commands.ts";
import type { Outgoing, Place, Platform } from "../gateway/platform.ts";
import { Router, type OpenRequest } from "../gateway/router.ts";
import { revisePrompt } from "../gateway/internal-prompts.ts";
import { sessionCommands } from "../gateway/session-commands.ts";
import { RoleTitler, type Titler } from "../gateway/title.ts";
import { installedMcp } from "../install/inventory.ts";
import { writtenEnvNames } from "../install/tools.ts";
import { installWiring } from "../install/wiring.ts";
import { log, type Level } from "../log.ts";
import { RotatingFileSink, terminalTee } from "../utils/log-file.ts";
import { postToHomeChannels, SHUTDOWN_NOTICE } from "./home.ts";
import { applyLiveConfig } from "./live-config.ts";
import { knownPlaces } from "./places.ts";
import { ensureFiles, memoryPaths, readMemory } from "../memory/files.ts";
import { loadRhoMcpConfig } from "../mcp/config.ts";
import { memoryCapDenial, noteDenial } from "../memory/guard.ts";
import { createNoteIndex, notesDir, recaller, type NoteIndex } from "../memory/notes.ts";
import { createSnapshots } from "../memory/snapshot.ts";
import { memorySearchTool, memoryStatusTool } from "../memory/tools.ts";
import { pruneActivity, runManualUpkeep, runUpkeepTask, type UpkeepTaskOptions } from "../memory/upkeep-run.ts";
import { ModelCatalog } from "../models/catalog.ts";
import { parseModelRef, type ModelRef } from "../models/ref.ts";
import { resolveRoles, type ResolvedRole } from "../models/roles.ts";
import { createModelRuntime, findModel, knownProviderIds, supportsImages, writeModelsJson } from "../models/runtime.ts";
import { buildPlatforms, checkPlatformTokens } from "./platforms.ts";
import { RoleGoalJudge, type GoalJudge } from "../reflect/goal.ts";
import { RoleReflector, type Reflector } from "../reflect/reflect.ts";
import { webFetchTool, type FetchDeps } from "../search/fetch.ts";
import { webSearchTool } from "../search/search.ts";
import { transcribe } from "../speech/client.ts";
import { speakTool } from "../speech/speak.ts";
import { transcribeTool } from "../speech/transcribe-tool.ts";
import { GoalStore, GrantStore, MetaStore, openDb, PlanStore, SavedRuleStore, SessionStore, WebSessionStore } from "../store/db.ts";
import { RunStore, type RunRecord } from "../store/runs.ts";
import { ApprovalRecordStore } from "../store/approvals.ts";
import { acquireDataDirLock } from "../store/lock.ts";
import { MediaCache } from "../store/media.ts";
import { recordUsageEvent, type UsageSink } from "../store/usage.ts";
import { TuiPlatform } from "../tui/platform.ts";
import { validateWebStartup } from "../web/auth.ts";
import { WEB_PLACE, WebPlatform } from "../web/platform.ts";
import { WebServer } from "../web/server.ts";
import { createSettingsHandler } from "../web/settings.ts";
import { handleLogsApi } from "../web/logs.ts";
import { handleUsageApi } from "../web/stats.ts";
import { handleActivityApi } from "../web/activity.ts";
import { restartServe } from "./restart.ts";

/** A startup failure that is not a config problem (for example a platform refusing to connect). */
export class StartupError extends Error {}

export interface ServeIo {
  /** The environment config lookup, .env loading and config parsing use; process.env outside tests. */
  env: Record<string, string | undefined>;
  exit(code: number): never;
  stderr(line: string): void;
  /** Platform factory, replaceable so tests need not connect to real messaging platforms. */
  createPlatforms?(a: { platforms: PlatformsConfig; runs: ReturnType<typeof loadConfig>["runs"]; commands: CommandRegistry; inbox: string; isNewPlace(key: string): boolean }): Platform[];
  /** Build only the platform the factory makes, and run no cron: `rho tui`'s private engine is this terminal's agent alone. */
  noPlatforms?: boolean;
  /** Skip the tui socket: the private engine talks to its renderer in-process. */
  noTuiSocket?: boolean;
  /** Skip starting the WebUI HTTP server (used by tests when needed). */
  noWeb?: boolean;
  /** Skip the signal handlers (tests). */
  signals?: boolean;
  /** CLI `--log-level` override (wins over `[log].level`). */
  logLevel?: string;
  /** Install `<data_dir>/logs/rho.log` rotating file sink and apply `[log].level` (enabled by `serve()`). */
  setupLog?: boolean;
  /** Whether stdout/stderr are terminals (controls terminal log tee under `setupLog`). */
  stdoutIsTty?: boolean;
  stderrIsTty?: boolean;
}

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
  // serve is the gateway for messaging platforms or the WebUI; the private `rho tui` engine supplies its own platform instead.
  if (!hasEnabledPlatform(cfg.platforms) && !webOn && !io.createPlatforms && !io.noTuiSocket) throw new ConfigError("no platform configured");
  // Messaging platforms start only when no factory is supplied and `noPlatforms` is not set, so only then are their tokens checked.
  if (!io.createPlatforms && !io.noPlatforms) checkPlatformTokens(cfg.platforms);
  if (webOn) validateWebStartup(cfg.web, log);
  // One engine per data dir: the lock is taken before anything else touches it and released on every way out.
  mkdirSync(cfg.paths.dataDir, { recursive: true });
  const release = acquireDataDirLock(cfg.paths.dataDir, io.noPlatforms ? "tui" : "serve");
  if (io.logLevel) log.setLevel(io.logLevel as Level);
  else if (io.setupLog) log.setLevel(cfg.log.level);
  const clearLogSink = io.setupLog
    ? (() => {
        const sink = new RotatingFileSink({
          dir: join(cfg.paths.dataDir, "logs"),
          maxBytes: cfg.log.maxSizeMb * 1024 * 1024,
          keep: cfg.log.keep,
          tee: terminalTee({
            ...(io.stdoutIsTty !== undefined ? { stdoutIsTty: io.stdoutIsTty } : {}),
            ...(io.stderrIsTty !== undefined ? { stderrIsTty: io.stderrIsTty } : {}),
          }),
        });
        log.setSink(sink.write);
        return () => log.setSink(undefined);
      })()
    : () => {};
  let stop: () => Promise<void>;
  try {
    stop = await buildGateway(io, cfg, release);
  } catch (e) {
    clearLogSink();
    release();
    throw e;
  }
  return async () => {
    try { await stop(); } finally { clearLogSink(); release(); }
  };
}

/** What the Router's wiring is made of: the gateway's pieces, so a test can build the same Router with fakes. */
export interface RouterDeps {
  cfg: ReturnType<typeof loadConfig>;
  runtime: ModelRuntime;
  envFile: string;
  store: SessionStore;
  plans: PlanStore;
  goals?: GoalStore;
  goalJudge?: GoalJudge;
  commands: CommandRegistry;
  roles: ReturnType<typeof resolveRoles>;
  defaultRole: ResolvedRole;
  reflector: Reflector | undefined;
  titler?: Titler;
  /** The real service: the Router begins each run on it and answers its prompts, and every session's tool hook asks it. */
  approvals: Approvals;
  /** Activity's run records; absent in tests that do not exercise Activity. */
  runStore?: RunStore;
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
  watchStore?: WatchStore;
  memPaths: ReturnType<typeof memoryPaths>;
  memLimits: { memoryBytes: number; userBytes: number };
  snapshotFor(r: OpenRequest): ReturnType<typeof createSnapshots>;
  releaseSnapshot?(sessionId: string): void;
  dataDir: string;
  workspace: string;
  home: string;
  /** Undo records for file writes; absent in tests that do not exercise /undo. */
  undo?: UndoStore;
  /** A session's install tools, built when it opens; they ask and vet through that session. */
  installToolsFor(r: OpenRequest): ToolDefinition[];
  outgoingFor(placeId: string): Outgoing | undefined;
  configuredMcpNames?: () => string[];
  peerPlatforms?: Set<string>;
  peerIdleOffloadDays?: number;
  recordUsage?: UsageSink;
  /** The providers' model lists, for the model pickers. */
  catalog?: ModelCatalog;
  /** The image cache history entries point at, when the platform shows images. */
  media?: MediaCache;
  /** Takes a place's pending watch context for the next owner message. */
  watchPending?(place: string): string[];
  /** Builds a recall block of matching memory notes for an owner message. */
  recall?(text: string, seen: (slug: string, rev: string) => boolean): string | undefined;
  /** Shared index of linked memory notes when memory is enabled. */
  noteIndex?: NoteIndex;
}

/** How the place picker names a platform whose home channel has no session yet. */
const PLATFORM_NAMES: Record<string, string> = { discord: "Discord", telegram: "Telegram", slack: "Slack", matrix: "Matrix", tui: "TUI", web: "WebUI" };

/** Web tools for every non-vetting session: `web_fetch` is always registered, `web_search` only when `[search]` is not off. */
export function searchToolsFor(search?: RhoConfig["search"], fetchOpts?: FetchDeps): ToolDefinition[] {
  return !search || search.provider === "off"
    ? [webFetchTool(fetchOpts)]
    : [webSearchTool(search), webFetchTool(fetchOpts)];
}

/** Speech tools for non-peer runs: `speak` when `[speech.tts]` is on, `transcribe` when `[speech.stt]` is. */
export function speechToolsFor(
  place: Place,
  out: Outgoing,
  speech: RhoConfig["speech"],
  workspace: string,
  peerPlatforms: ReadonlySet<string>,
): ToolDefinition[] {
  if (peerPlatforms.has(place.platform)) return [];
  return [
    ...(speech.tts ? [speakTool({ tts: speech.tts, outbox: join(workspace, "outbox"), out })] : []),
    ...(speech.stt ? [transcribeTool({ stt: speech.stt, workspace })] : []),
  ];
}

/** The Router with serve's wiring. */
export function buildRouter(d: RouterDeps): Router {
  const {
    cfg, runtime, envFile, store, plans, goals, goalJudge, commands, roles, defaultRole, reflector, titler, approvals, describeImages,
    openAgent, common: commonAt, sessionDirFor, toolsFor, cronOn, cronCtx, cronStore, watchStore, memPaths, memLimits, snapshotFor,
    dataDir, workspace, home, outgoingFor, media, peerPlatforms, peerIdleOffloadDays, undo, runStore,
  } = d;
  const openCommon = commonAt;
  const agentDirPath = openCommon().agentDir ?? (typeof memPaths?.memory === "string" ? dirname(memPaths.memory) : undefined);
  const memNotesDir = agentDirPath ? notesDir(agentDirPath) : undefined;
  const noteIndex = d.noteIndex ?? (memNotesDir ? createNoteIndex(memNotesDir, log) : undefined);
  const memoryToolsFor = (snap: ReturnType<typeof createSnapshots> | undefined): ToolDefinition[] => {
    if (!snap) return [];
    const noteOpts = noteIndex && memNotesDir ? { index: noteIndex, dir: memNotesDir, noteBytes: cfg.memory.noteBytes ?? 2048 } : undefined;
    return [
      ...(noteIndex ? [memorySearchTool({ index: noteIndex, sessions: { root: dataDir } })] : []),
      memoryStatusTool(snap, { paths: memPaths, limits: memLimits, ...(noteOpts ? { notes: noteOpts } : {}) }),
    ];
  };
  const memoryGuardDenial = (call: { tool: string; input: Record<string, unknown> }) =>
    memoryCapDenial(call, { paths: memPaths, limits: memLimits, workspace, home }) ??
    (memNotesDir
      ? noteDenial(call, { paths: memPaths, limits: memLimits, workspace, home, notesDir: memNotesDir, noteBytes: cfg.memory.noteBytes ?? 2048 })
      : undefined);
  // Tests build a partial cfg; no [acp] table means no ACP agents.
  const acpAgents = cfg.acp?.agents ?? {};
  const searchTools = searchToolsFor(cfg.search);
  const usageFor = (r: { usageContext?: OpenRequest["usageContext"] }): Partial<Pick<OpenAgentOptions, "usage">> =>
    d.recordUsage && r.usageContext ? { usage: { context: r.usageContext, record: d.recordUsage } } : {};
  const router: Router = new Router({
    ...(reflector
      ? {
        reflect: {
          reflector,
          get maxChars() { return cfg.reflect.maxChars; },
          get withheld() { return cfg.reflect.withheldResults; },
          revise: async (agent, view, verdict, _turn, runPrompt) => {
            // The Router only calls this for a concern or a blocker.
            const note = verdict.kind === "concern" || verdict.kind === "blocker" ? verdict.note : "";
            const kind = verdict.kind === "blocker" ? "BLOCKER" : "CONCERN";
            const text = revisePrompt(kind, note, view.ownerText);
            const r = await (runPrompt ? runPrompt(text) : agent.prompt(text));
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
    ...(goals ? { goals } : {}),
    goal: cfg.goal,
    ...(goalJudge ? { goalJudge } : {}),
    ...(media ? { media } : {}),
    ...(d.watchPending ? { watchPending: d.watchPending } : {}),
    ...(d.recall ? { recall: d.recall } : {}),
    runs: cfg.runs,
    sessions: cfg.sessions,
    commands,
    approvals,
    undo,
    ...(d.runStore ? { runStore: d.runStore } : {}),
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
          customTools: snap
            ? [
                ...(noteIndex ? [memorySearchTool({ index: noteIndex })] : []),
                memoryStatusTool(snap, {
                  paths: memPaths,
                  limits: memLimits,
                  ...(memNotesDir && noteIndex ? { notes: { index: noteIndex, dir: memNotesDir, noteBytes: cfg.memory.noteBytes ?? 2048 } } : {}),
                }),
              ]
            : [],
          approval: {
            check: async (call, o) => {
              if (call.tool === "write" || call.tool === "edit") {
                const capDenied = memoryGuardDenial(call);
                if (capDenied) return capDenied;
                const raw = typeof call.input.path === "string" ? call.input.path : "";
                const resolved = raw ? resolveToolPath(raw, { workspace, home }) : "";
                if (!resolved || !isUnlinkedMemoryFile(resolved, realish(resolved), memList, memNotesDir ? [memNotesDir] : undefined)) {
                  return { allow: false, why: "upkeep may only write MEMORY.md, USER.md or notes", endRun: false };
                }
                return approvals.check(r.approvalKey, call, o);
              }
              if (call.tool === "read" || call.tool === "memory_status" || call.tool === "memory_search") {
                return approvals.check(r.approvalKey, call, o);
              }
              return { allow: false, why: `${call.tool} is not an upkeep tool`, endRun: false };
            },
          },
          ...(snap ? { memory: { snap, idleRefreshMinutes: cfg.memory.idleRefreshMinutes } } : {}),
        });
      }
      const cronSessionDir = () => {
        const d = join(dataDir, "cron", "sessions");
        mkdirSync(d, { recursive: true });
        return d;
      };
      const slot = planSlot(plans, r.sessionId, r.persist);
      const openMain = async () => {
        try {
          const agent = await openAgent({
            ...openCommon(),
            ...usageFor(r),
            sessionDir: r.persist ? sessionDirFor(r.platform) : r.persistFile || r.file ? cronSessionDir() : sessionDirFor(r.platform),
            model: r.model,
            sessionFile: r.file,
            ephemeral: !r.persist && !r.persistFile && !r.file,
            // Main, detached and cron sessions carry the owner's SOUL.md; subagents and upkeep open elsewhere, without it.
            soul: true,
            customTools: [
              ...toolsFor(r.place(), r.sink),
              ...(cronOn
                ? [
              ...cronTools({ ...cronCtx, ownPlace: r.place }),
              cronHistoryTool(cronStore),
              ...(watchStore ? [watchHistoryTool(watchStore, cronStore, { timeZone: cfg.timezone })] : []),
            ]
                : []),
              ...(snap ? memoryToolsFor(snap) : []),
              updatePlanTool(slot),
              ...searchTools,
              ...a2aToolsFor(cfg.a2a?.agents ?? {}, (call, o) => approvals.check(r.approvalKey, call, o ?? {})),
              ...d.installToolsFor(r),
              subagentTool({
                run: (task, role, background, cwd) => router.spawnSubagent(router.sessionState(r.sessionId), task, role, background, cwd),
                roleChoices: () => [
                  ...[...roles].filter(([, v]) => v).map(([name, v]) => ({ name, model: `${v!.primary.provider}/${v!.primary.model}` })),
                  ...Object.entries(acpAgents).map(([name, a]) => ({ name: `acp:${name}`, model: `ACP agent (${a.command})` })),
                ],
              }),
              subagentSendTool({
                send: (id, message, background) => router.sendToSubagent(router.sessionState(r.sessionId), id, message, background),
              }),
            ],
            plan: slot.get,
            ...(goals && r.persist
              ? {
                goal: () => {
                  const g = goals.get(r.sessionId);
                  return g && g.status === "active" && g.round > 0
                    ? { text: g.text, round: g.round, maxRounds: g.maxRounds }
                    : undefined;
                },
              }
              : {}),
            liveSubagents: () => router.subagentInfos(r.sessionId),
            approval: {
              check: async (call, o) => {
                // The memory cap is checked before approval: a write that cannot fit is refused, not debated.
                const denied = cfg.memory.enabled ? memoryGuardDenial(call) : undefined;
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
          if (r.persist && d.releaseSnapshot) {
            const origDispose = agent.dispose.bind(agent);
            agent.dispose = async () => {
              try {
                await origDispose();
              } finally {
                d.releaseSnapshot!(r.sessionId);
              }
            };
          }
          return agent;
        } catch (e) {
          if (r.persist) d.releaseSnapshot?.(r.sessionId);
          throw e;
        }
      };
      return openMain();
    },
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
      const slot = planSlot(plans, r.sessionId, false);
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
            ? [
              ...cronTools({ ...cronCtx, ownPlace: r.place }),
              cronHistoryTool(cronStore),
              ...(watchStore ? [watchHistoryTool(watchStore, cronStore, { timeZone: cfg.timezone })] : []),
            ]
            : []),
          ...(snap ? memoryToolsFor(snap) : []),
          updatePlanTool(slot),
          ...searchTools,
        ],
        plan: slot.get,
        approval: {
          check: async (call, o) => {
            const denied = cfg.memory.enabled ? memoryGuardDenial(call) : undefined;
            return denied ?? approvals.check(r.approvalKey, call, o);
          },
        },
        ...(snap ? { memory: { snap, idleRefreshMinutes: cfg.memory.idleRefreshMinutes } } : {}),
        subagent: true,
      });
    },
    openBtw: (r) =>
      openAgent({
        ...openCommon(),
        ...usageFor(r),
        sessionDir: sessionDirFor(r.platform),
        model: r.model,
        ephemeral: true,
        noMcp: true,
        btw: {
          systemPrompt: r.snapshot.systemPrompt,
          messages: r.snapshot.messages,
          searchTools,
        },
        approval: { check: (call, o) => approvals.check(r.approvalKey, call, o) },
      }),
    // Detached sessions and moves post to a place no message came from, routed by the place's platform prefix.
    outgoingFor,
    ...(peerPlatforms ? { peerPlatforms } : {}),
    ...(peerIdleOffloadDays !== undefined ? { peerIdleOffloadDays } : {}),
    openAcp: async (name, o) => {
      const agentConfig = acpAgents[name];
      if (!agentConfig) throw new Error(`No ACP agent "${name}".`);
      return new AcpAgent({
        name,
        config: agentConfig,
        workspace,
        hiddenEnv: () => {
          const hidden = openCommon().hiddenEnv;
          return typeof hidden === "function" ? hidden() : hidden;
        },
        approvalKey: o.approvalKey,
        ...(o.cwd ? { cwd: o.cwd } : {}),
        check: (call, co) => approvals.check(o.approvalKey, call, co ?? {}),
        completeUndo: (id, ok) => approvals.completeUndo(id, ok),
        progress: o.progress,
      });
    },
    acpAgents: () => Object.keys(acpAgents),
  });
  return router;
}

function validateRoleModels(
  runtime: ModelRuntime,
  roles: ReturnType<typeof resolveRoles>,
  opts: { approvalDecision?: boolean; providers?: Record<string, { baseUrl?: string }> } = {},
): void {
  for (const [name, r] of roles) {
    if (!r) continue;
    const isDecisionRole = Boolean(opts.approvalDecision && name === "approval");
    for (const ref of [r.primary, ...r.fallback]) {
      if (isDecisionRole) {
        const baseUrl = opts.providers?.[ref.provider]?.baseUrl ?? runtime.getProvider(ref.provider)?.baseUrl;
        if (!baseUrl) {
          throw new ConfigError(`roles.${name}: unknown provider "${ref.provider}" (no base URL for Decisions API)`);
        }
      } else {
        try { findModel(runtime, ref); } catch (e) { throw new ConfigError(`roles.${name}: ${(e as Error).message}`); }
      }
    }
    for (const ref of r.fallback) {
      if (!runtime.getProviderAuthStatus(ref.provider).configured)
        log.warn(`roles.${name}: fallback ${ref.provider}/${ref.model} has no credentials for provider ${ref.provider}; it will be skipped`, "serve");
    }
  }
}

async function buildGateway(io: ServeIo, cfg: ReturnType<typeof loadConfig>, releaseLock?: () => void): Promise<() => Promise<void>> {
  const { dataDir, workDir } = cfg.paths;
  const db = openDb(join(dataDir, "rho.db"));
  // The WebUI's platform is built later; this holder carries Activity's live frames once it exists.
  const activityLive: { run?: (record: RunRecord) => void; pinned?: () => void } = {};
  const runStore = new RunStore(db, { onChange: (record) => activityLive.run?.(record) });
  // A row still `running` was left by a crash; a resumed run will get its own `resume` row.
  runStore.markInterrupted();
  const approvalRecords = new ApprovalRecordStore(db);
  const media = new MediaCache(join(dataDir, "media"));
  // Undo records outlive a restart: the store rebuilds its index from the directories it kept.
  const undo = new UndoStore(join(dataDir, "undo"), { resolvePath: realish });
  const rulesFile = join(cfg.paths.configDir, "rules.toml");
  const ruleFile = new RuleFile(rulesFile, log, new SavedRuleStore(db));
  try { ruleFile.load(); } catch (e) { db.close(); throw e; }

  const agentDir = join(dataDir, "agent");
  const soulProblem = soulWarning(agentDir);
  if (soulProblem) log.warn(soulProblem, "serve");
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
  const catalog = new ModelCatalog({
    runtime,
    providers: cfg.providers,
    agentDir,
    builtinIds: await knownProviderIds(agentDir),
    rewriteModelsJson: () => writeModelsJson(agentDir, cfg.providers, cfg.models),
  });
  void catalog.refresh().catch(() => {});

  const roles = resolveRoles(cfg.roles, { approvalDecision: cfg.experimental.approvalDecision });
  validateRoleModels(runtime, roles, { approvalDecision: cfg.experimental.approvalDecision, providers: cfg.providers });
  const defaultRole = roles.get("default");
  const compactRole = roles.get("compact");
  const visionRole = roles.get("vision");
  const cronRole = roles.get("cron");
  if (!defaultRole || !compactRole || !visionRole || !cronRole) throw new ConfigError("roles.default is required");

  const recordUsage: UsageSink = (ev) => recordUsageEvent(db, ev);
  const describeImages = visionDescriber(runtime, visionRole, recordUsage);
  const envFile = join(cfg.paths.configDir, ".env");
  const hiddenEnv = () => {
    const fresh = loadDotenv(envFile, {});
    return hiddenEnvNames({ ...cfg, dotenvNames: [...new Set([...cfg.dotenvNames, ...fresh, ...writtenEnvNames()])] }, runtime);
  };
  const openCommon = () => ({ agentDir, envFile, workspace, timezone: cfg.timezone, runtime, compactModel: compactRole.primary, hiddenEnv });

  const denyAll = { check: async () => ({ allow: false as const, why: "this session runs no tools", endRun: true }) };
  const probe = await openAgent({ ...openCommon(), sessionDir: sessionDirFor("probe"), ephemeral: true, model: defaultRole.primary, approval: denyAll, noMcp: true });
  await probe.dispose();

  const store = new SessionStore(db);
  const plans = new PlanStore(db);
  const goals = new GoalStore(db);
  const cronStore = new CronStore(db);
  const watchStore = new WatchStore(db);
  const metaStore = new MetaStore(db);
  const webSessions = new WebSessionStore(db);
  webSessions.prune();

  const home = io.env.HOME ?? homedir();
  const ownerVars: Record<string, string> = {};
  for (const n of ["XDG_DATA_HOME", "XDG_CONFIG_HOME", "RHO_CONFIG"]) if (io.env[n]) ownerVars[n] = io.env[n]!;
  const memPaths = memoryPaths(agentDir);
  const memLimits = { memoryBytes: cfg.memory.memoryBytes, userBytes: cfg.memory.userBytes };
  /** A watch's gate and triage, shared by the scheduler and by `cron_add`/`cron_edit`'s one-off check. */
  const watchGate = (entry: CronEntry) => runGate(entry, {
    dataDir, workspace, agentDir, envFile,
    env: io.env,
    hiddenEnv: openCommon().hiddenEnv,
  });
  const watchTriage = (entry: CronEntry, items: readonly string[], runId?: string) => triageItems({
    runtime,
    role: roles.get(entry.role ?? "smol") ?? defaultRole,
    criteria: entry.criteria ?? "",
    userText: cfg.memory.enabled ? readMemory(memPaths, memLimits).text.user : "",
    items,
    cronEntryId: entry.id,
    ...(runId ? { runId } : {}),
    roleName: entry.role ?? "smol",
    onUsage: recordUsage,
  });
  const approvalDecider = cfg.experimental.approvalDecision
    ? new DecisionDecider({
        runtime,
        role: roles.get("approval")!,
        providers: cfg.providers,
        onUsage: recordUsage,
      })
    : new RoleDecider(runtime, roles.get("approval")!, undefined, undefined, undefined, recordUsage);
  const approvals = new Approvals({
    config: cfg.approval,
    ruleFile,
    grants: new GrantStore(db),
    decider: approvalDecider,
    workspace, home,
    protectedFiles: [cfg.paths.configFile, envFile, rulesFile],
    rhoPid: process.pid,
    ownerVars,
    undo,
    onRecord: (record) => approvalRecords.add(record),
    onPromptChange: () => activityLive.pinned?.(),
    cronHasPreGrants: (id) => (findEntry(cronStore, id)?.preGrants.length ?? 0) > 0,
    cronEntry: (id) => findEntry(cronStore, id),
    installPaths: { agentDir, dataDir },
    agentExempt: Object.values(memPaths),
    agentExemptDirs: [notesDir(agentDir)],
  });
  log.info(
    `approval mode ${cfg.approval.mode}${cfg.experimental.approvalDecision ? " (experimental decision model)" : ""}`,
    "serve",
  );

  const commands = new CommandRegistry();
  for (const c of coreCommands({ models: catalog })) commands.register(c);
  for (const c of sessionCommands()) commands.register(c);
  for (const c of approvalCommands()) commands.register(c);
  for (const c of undoCommands()) commands.register(c);

  const memNotesDir = notesDir(agentDir);
  const noteIndex = cfg.memory.enabled ? createNoteIndex(memNotesDir, log) : undefined;
  const memSnaps = new Map<string, ReturnType<typeof createSnapshots>>();
  const snapshotFor = (r: OpenRequest) => {
    let snap = memSnaps.get(r.sessionId);
    if (!snap) {
      snap = createSnapshots({ paths: memPaths, limits: memLimits, notesDir: memNotesDir });
      if (r.persist) memSnaps.set(r.sessionId, snap);
    }
    return snap;
  };
  const releaseSnapshot = (sessionId: string) => {
    memSnaps.delete(sessionId);
  };
  const recallFn = noteIndex
    ? recaller(noteIndex, {
        get maxNotes() { return cfg.memory.injectMaxNotes; },
        get maxBytes() { return cfg.memory.injectMaxBytes; },
        get genericShare() { return cfg.memory.genericShare; },
      })
    : undefined;
  if (cfg.memory.enabled) {
    ensureFiles(memPaths);
    mkdirSync(memNotesDir, { recursive: true });
  }

  const cronScheduler: { current?: Scheduler } = {};
  const cronCtx = {
    store: cronStore,
    timeZone: cfg.timezone,
    timeoutSeconds: cfg.cron.jobTimeoutSeconds,
    now: () => new Date(),
    scheduler: { nudge: () => cronScheduler.current?.nudge() },
    watch: {
      store: watchStore,
      validateGate: (gate: Parameters<typeof gateProblem>[0]) =>
        gateProblem(gate, { dataDir, mcpServers: loadRhoMcpConfig(agentDir).servers.map((m) => m.name) }),
      runGate: watchGate,
    },
    homePlaceOf: async (place: Place) => platformFor(place)?.homePlace?.(),
  };
  const cronOn = cfg.cron.enabled && !io.noPlatforms;
  if (cronOn) commands.register(cronCommand(cronCtx));
  commands.register(helpCommand(commands));

  const isNewPlace = (k: string) => !store.attached(k)?.file;
  const transcribeAudio = cfg.speech.stt
    ? (audio: { bytes: Uint8Array; name: string; mimeType?: string }) => transcribe(cfg.speech.stt!, audio)
    : undefined;
  const messaging: Platform[] = io.createPlatforms
    ? io.createPlatforms({ platforms: cfg.platforms, runs: cfg.runs, commands, inbox, isNewPlace })
    : io.noPlatforms
      ? []
      : [...buildPlatforms(cfg, {
          commands, inbox, isNewPlace, cronStore, secretTimeoutMs: () => cfg.approval.timeoutSeconds * 1000, dataDir,
          ...(transcribeAudio ? { transcribe: transcribeAudio } : {}),
        }).values()];
  const tui = io.noTuiSocket ? undefined : new TuiPlatform({
    path: join(dataDir, "rho.sock"), runs: cfg.runs, commands, workspace,
    secretTimeoutMs: () => cfg.approval.timeoutSeconds * 1000,
  });
  const webOn = cfg.web.enabled && !io.noPlatforms && !io.noWeb;
  const webPlatform = webOn
    ? new WebPlatform({
        workspace, inbox, commands, media,
        listSessions: (k) => router.sessionList(k),
        cleanupProgress: () => cfg.runs.cleanupProgress,
        secretTimeoutMs: () => cfg.approval.timeoutSeconds * 1000,
      })
    : undefined;
  if (webPlatform) {
    activityLive.run = (record) => webPlatform.broadcastActivityRun(record);
    activityLive.pinned = () => webPlatform.broadcastActivityPinned();
  }
  const platforms = new Map<string, Platform>();
  for (const p of messaging) platforms.set(p.name, p);
  if (tui) platforms.set(tui.name, tui);
  if (webPlatform) platforms.set(webPlatform.name, webPlatform);
  /** The platform a place lives on, by its name; undefined for one not running here (or a non-platform place such as `cron:upkeep`). */
  const platformNamed = (name: string): Platform | undefined => platforms.get(name);
  const platformFor = (place: Place): Platform | undefined => platformNamed(place.platform);
  const peerPlatforms = new Set<string>();
  const toolsFor = (place: Place, out: Outgoing): ToolDefinition[] => [
    ...(platformFor(place)?.messageTools(place, out) ?? []),
    ...speechToolsFor(place, out, cfg.speech, workspace, peerPlatforms),
  ];

  const a2aCfg = cfg.platforms.a2a;
  let a2aPlatform: A2aPlatform | undefined;
  if (a2aCfg?.enabled) {
    if (!webOn) {
      log.warn("platforms.a2a needs the WebUI HTTP server; not starting it", "a2a");
    } else if (!a2aCfg.token) {
      log.warn(`${a2aCfg.tokenEnv} is not set (platforms.a2a.token_env); not starting A2A`, "a2a");
    } else {
      const homeOutgoing = async (): Promise<Outgoing | undefined> => {
        for (const p of platforms.values()) {
          if (p.name === "a2a" || !p.homePlace) continue;
          const id = await p.homePlace();
          const out = id ? p.outgoing?.(id) : undefined;
          if (out) return out;
        }
        return platforms.get("web")?.outgoing?.(`${WEB_PLACE.platform}:${WEB_PLACE.key}`);
      };
      a2aPlatform = new A2aPlatform(a2aCfg, { workspace, homeOutgoing, log });
      messaging.push(a2aPlatform);
      platforms.set(a2aPlatform.name, a2aPlatform);
      peerPlatforms.add(a2aPlatform.name);
    }
  }

  const reflectRole = roles.get("reflect");
  const reflector = reflectRole ? new RoleReflector(runtime, reflectRole.primary, undefined, () => cfg.reflect.timeoutSeconds * 1000, undefined, recordUsage) : undefined;
  const goalJudge = new RoleGoalJudge(runtime, reflectRole?.primary, undefined, () => cfg.reflect.timeoutSeconds * 1000, undefined, recordUsage);
  const titleRole = roles.get("title");
  const router = buildRouter({
    cfg, runtime, envFile, store, plans, goals, goalJudge, commands, roles, defaultRole, reflector, approvals,
    undo, runStore,
    ...(titleRole ? { titler: new RoleTitler(runtime, titleRole.primary, undefined, undefined, recordUsage) } : {}),
    describeImages, openAgent, common: openCommon, sessionDirFor, toolsFor, cronOn, cronCtx, cronStore, watchStore,
    memPaths, memLimits, snapshotFor, releaseSnapshot, dataDir, workspace, home, media,
    installToolsFor: (r) => install.toolsFor(r),
    outgoingFor: (id) => platformNamed(id.slice(0, Math.max(0, id.indexOf(":"))))?.outgoing(id),
    configuredMcpNames: () => installedMcp(agentDir).map((m) => m.name),
    peerPlatforms,
    peerIdleOffloadDays: a2aCfg?.idleOffloadDays ?? 30,
    recordUsage,
    catalog,
    watchPending: (place) => watchStore.takePending(place, new Date()).map((row) => {
      const entry = cronStore.get(row.entryId);
      return `${entry ? entryName(entry) : row.entryId} (${row.at.toISOString()}):\n${row.text}`;
    }),
    ...(recallFn ? { recall: recallFn } : {}),
    ...(noteIndex ? { noteIndex } : {}),
  });

  const install = installWiring({
    agentDir, dataDir, configDir: cfg.paths.configDir, localRoots: [workspace],
    searchTools: searchToolsFor(cfg.search, { blockPrivate: true }), approvals, reservedEnv: hiddenEnv,
    router: () => router,
  });
  for (const c of install.commands()) commands.register(c);

  const UPKEEP_PLACE: Place = { platform: "cron", key: "upkeep", title: "upkeep" };
  const runUpkeep = (o: Omit<UpkeepTaskOptions, "paths" | "timeZone">) => {
    // The nightly upkeep's code side prunes old Activity rows before the model's pass (never by the model).
    pruneActivity({
      pruneRuns: (before) => runStore.pruneBefore(before),
      pruneApprovals: (before) => approvalRecords.pruneBefore(before),
      pruneWatchHistory: (before) => watchStore.pruneHistoryBefore(new Date(before)),
    });
    return runUpkeepTask(dataDir, (prompt, u) => {
      const role = roles.get(u.roleName) ?? roles.get("memory") ?? cronRole;
      return router.unattended(UPKEEP_PLACE, prompt, u.preGrants, role, {
        upkeep: true,
        ...(u.cronEntryId ? { cronEntryId: u.cronEntryId } : {}),
        roleName: u.roleName,
      });
    }, {
      ...o,
      paths: memPaths,
      timeZone: cfg.timezone,
      ...(noteIndex ? { notes: { index: noteIndex, dir: memNotesDir, genericShare: cfg.memory.genericShare } } : {}),
    });
  };

  let stopAll: (() => Promise<void>) | undefined;
  let webServer: WebServer | undefined;
  const settingsHandler = webPlatform
    ? createSettingsHandler({
        configFile: cfg.paths.configFile, envFile, agentDir, runtime, catalog, env: io.env,
        webSessions,
        onWebCredentialsChanged: () => webServer?.closeAuthenticatedSockets(),
        onConfigChanged: (next, live, env) => applyLiveConfig({ cfg, log, approvals, hooks: {} }, next, live, env),
        settings2: {
          dataDir, workspace, cronStore, metaStore,
          watch: {
            store: watchStore,
            validateGate: (gate) => gateProblem(gate, { dataDir, mcpServers: loadRhoMcpConfig(agentDir).servers.map((m) => m.name) }),
            runGate: watchGate,
          },
          get scheduler() { return cronScheduler.current; },
          timeZone: cfg.timezone, cronTimeoutSeconds: cfg.cron.jobTimeoutSeconds,
          memPaths, memLimits, ruleFile, rulesPath: rulesFile,
          onOwnerEdit: () => router.reloadOpenSessions(),
          memoryEnabled: cfg.memory.enabled,
          ...(noteIndex ? { notes: { index: noteIndex, dir: memNotesDir, noteBytes: cfg.memory.noteBytes } } : {}),
          places: async () => {
            const homes = await Promise.all([...platforms.values()].map(async (p) => {
              // A home channel that cannot be resolved (the platform is down) is simply not offered.
              const id = await p.homePlace?.().catch(() => undefined);
              return id ? { id, platform: PLATFORM_NAMES[p.name] ?? p.name } : undefined;
            }));
            return knownPlaces({
              homes: homes.filter((h): h is { id: string; platform: string } => h !== undefined),
              sessions: store.places(),
              peerPlatforms,
              web: true,
            });
          },
          runInstall: (request, callbacks, signal) => install.runWeb(request, WEB_PLACE, callbacks, signal),
          runUpkeepNow: async () => {
            const upkeep = cronStore.list().find((e) => e.upkeep);
            if (upkeep && cronScheduler.current) {
              const res = cronScheduler.current.runNow(upkeep.id);
              if (!res.ok) throw new Error(res.error);
              return res;
            }
            return runManualUpkeep({ metaStore, run: (since) => runUpkeep({ since }) });
          },
          refreshLive: () => router.refresh(WEB_PLACE),
        },
        onRestart: () => restartServe({
          stopCron: async () => { await cronScheduler.current?.stop(); },
          drain: () => router.drain(),
          stopAll: async () => { await stopAll?.(); },
          releaseLock: () => { releaseLock?.(); },
          exit: io.exit,
          env: io.env,
        }),
      })
    : undefined;

  webServer = webPlatform
    ? new WebServer({
        web: cfg.web, sessions: webSessions, ws: webPlatform.wsHandlers,
        onMedia: (ctx) => media.serve(ctx.url.pathname.slice("/media/".length)),
        ...(a2aPlatform ? { a2a: a2aPlatform } : {}),
        ...(cronOn
          ? {
              webhook: webhookHandler({
                store: cronStore,
                scheduler: {
                  enqueueWebhook: (id, payload) =>
                    cronScheduler.current?.enqueueWebhook(id, payload) ?? { ok: false, status: 404, error: "Cron scheduler is not ready" },
                },
              }),
            }
          : {}),
        onApi: async (ctx) =>
          (await webPlatform.handleApi(ctx)) ??
          (await handleActivityApi(ctx, {
            runs: runStore,
            approvals: approvalRecords,
            ...(undo ? { undo } : {}),
            pendingAll: () => approvals.pendingAll(),
            answerById: (id, choice) => approvals.answerById(id, choice),
            stopRun: (runId) => router.stopRun(runId),
            sessionFile: (sessionId) => store.get(sessionId)?.file ?? undefined,
          })) ??
          handleUsageApi(ctx, db, cfg.timezone) ??
          (await handleLogsApi(ctx, join(dataDir, "logs"))) ??
          (await settingsHandler?.(ctx)),
      })
    : undefined;

  await tui?.start(router).catch((e) => log.warn(`the tui socket is not available: ${(e as Error).message}`, "serve"));
  // The web chat and the WebUI server are rho's own: a failure there stops serve. A messaging platform that cannot
  // start (a bad token, its service unreachable) is logged and left out; rho keeps serving on the rest, and the
  // WebUI and the terminal stay usable even when every messaging platform failed.
  const started: Platform[] = [];
  let webServerStarted = false;
  let startingName = "the platform";
  try {
    if (webPlatform) {
      startingName = webPlatform.name;
      await webPlatform.start(router);
      started.push(webPlatform);
    }
    if (webServer) {
      startingName = "web";
      webServer.start();
      webServerStarted = true;
    }
  } catch (e) {
    await router.shutdown().catch(() => {});
    if (webServerStarted) await webServer?.stop().catch(() => {});
    for (const p of [...started].reverse()) {
      await p.stop().catch(() => {});
    }
    await tui?.stop().catch(() => {});
    db.close();
    await runtime.settleCredentialWrites().catch(() => {});
    throw new StartupError(`${startingName} failed to start: ${e instanceof Error ? e.message : String(e)}`);
  }
  for (const p of messaging) {
    try {
      await p.start(router);
    } catch (e) {
      log.error(`${p.name} failed to start: ${e instanceof Error ? e.message : String(e)}; serving without it`, "serve");
      platforms.delete(p.name);
      await p.stop().catch(() => {});
    }
  }

  const scheduler = cronOn
    ? new Scheduler({
        store: cronStore,
        target: cronTarget((p) => {
          const plat = platformFor(p);
          return plat?.post ? (place, text) => plat.post!(place, text) : undefined;
        }),
        runTask: cronTaskRunner({
          cronStore, roles, cronRole, runUpkeep,
          ...(recallFn ? { recall: (text) => recallFn(text) } : {}),
          runUnattended: (place, prompt, preGrants, role, meta) => router.unattended(place, prompt, preGrants, role, meta),
        }),
        dataDir, workspace, timeZone: cfg.timezone,
        everyMs: cfg.cron.tickSeconds * 1000,
        env: io.env,
        hiddenEnv: openCommon().hiddenEnv,
        autoResume: cfg.runs.autoResume,
        watch: { store: watchStore, gate: watchGate, triage: watchTriage },
        runs: runStore,
      })
    : undefined;
  cronScheduler.current = scheduler;
  if (cfg.memory.enabled && cronOn) {
    ensureUpkeepEntry(cronStore, metaStore, { now: new Date(), timeZone: cfg.timezone, timeoutSeconds: cfg.cron.jobTimeoutSeconds });
  }
  scheduler?.start();
  if (!io.noPlatforms) {
    await router.resumeInterrupted();
  }
  const sweep = setInterval(() => { router.sweepIdle().catch((e) => log.error(`idle sweep failed: ${e}`, "serve")); }, 60_000);
  log.info(`rho serving from ${cfg.paths.configFile} (data ${dataDir}, work ${workDir})`, "serve");

  stopAll = async () => {
    log.info("rho is shutting down", "serve");
    // Before anything stops: the platforms are still connected.
    await postToHomeChannels([...platforms.values()], SHUTDOWN_NOTICE);
    clearInterval(sweep);
    scheduler?.stopTicking();
    await router.shutdown();
    await scheduler?.stop();
    await webServer?.stop().catch(() => {});
    for (const p of [...platforms.values()].reverse()) {
      if (p === tui) {
        await p.stop().catch((e) => log.warn(`could not close the tui socket: ${(e as Error).message}`, "serve"));
      } else {
        await p.stop().catch((e) => log.warn(`stopping ${p.name} failed: ${(e as Error).message}`, "serve"));
      }
    }
    db.close();
    await runtime.settleCredentialWrites();
  };
  return stopAll;
}
