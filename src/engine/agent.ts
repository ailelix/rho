import type { ImageContent, Model } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager,
  type CompactionResult, type ModelRuntime, type SessionShutdownEvent, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ModelRef } from "../models/ref.ts";
import { findModel } from "../models/runtime.ts";
import { approvalExtension, btwPromptExtension, clockExtension, goalExtension, soulExtension, compactRoleExtension, liveSubagentsExtension, memoryExtension, planExtension, mcpHintExtension, skillsDirExtension, subagentExtension, type ApprovalHook, type GoalPromptInfo, type LiveSubagentInfo } from "./extensions.ts";
import type { Snapshots } from "../memory/snapshot.ts";
import { readSoul, soulSection } from "./soul.ts";
import type { PlanStep } from "../store/db.ts";
import { nudgeLine } from "../memory/nudge.ts";
import { readerTools } from "./reader-tools.ts";
import { log } from "../log.ts";
import { loadRhoMcpConfig } from "../mcp/config.ts";
import { McpStatusTracker, type McpStatusSnapshot } from "../mcp/transport.ts";
import { agentBashTool, type HiddenEnv } from "./shell.ts";
import { RHO_SYSTEM_PROMPT } from "./prompt.ts";
import { btwSnapshotFromSession, snapshotFromSession, type BtwSnapshot, type ContextSnapshot } from "./context.ts";
import type { UsageSink, UsageSource } from "../store/usage.ts";

export interface OpenAgentUsageContext {
  source: UsageSource;
  sessionId?: string;
  cronEntryId?: string;
  /** The current run, so Activity can join this call's tokens and cost to its run record. */
  runId?: string;
  role?: string;
}

export interface OpenAgentUsage {
  context: OpenAgentUsageContext | (() => OpenAgentUsageContext);
  record: UsageSink;
}

export interface RunEvents {
  onTurnEnd?(turn: number): void;
  onToolStart?(tool: string, args: unknown): void;
  /** The tool's result as text and error flag, for reflect and detailed progress. */
  onToolEnd?(tool: string, args: unknown, result: string, isError?: boolean): void;
}

/** What the gateway reads from a message: its role, its content, and how an assistant message ended. */
export interface RunMessage { role: string; content?: unknown; stopReason?: string; errorMessage?: string }

/**
 * What one prompt() call produced. pi may compact inside prompt() and replace the context with a
 * summary plus its tail, so an index into the context taken before the call is meaningless after it.
 */
export interface RunMessages {
  /** This call's assistant messages, in order, from pi's message_end events. */
  assistantMessages: RunMessage[];
}

export interface Agent {
  readonly sessionFile: string | undefined;
  readonly isStreaming: boolean;
  readonly modelRef: string;
  prompt(text: string, images?: ImageContent[], events?: RunEvents): Promise<RunMessages>;
  steer(text: string, images?: ImageContent[]): Promise<void>;
  abort(): Promise<void>;
  setModel(ref: ModelRef): Promise<void>;
  contextTokens(): number | null;
  /** The model's context window; null when unknown. */
  contextWindow(): number | null;
  /** Non-mutating snapshot of live context state (system prompt sections, active tools, messages) for `/context`. */
  contextSnapshot(fallbackWindow?: number | null): ContextSnapshot;
  /** Non-mutating snapshot of system prompt, messages, and current model for `/btw`. */
  btwSnapshot(): BtwSnapshot;
  compact(): Promise<void>;
  /** Reloads skills and reconnects MCP servers (pi's AgentSession.reload). */
  reload(): Promise<void>;
  /** Current MCP server connection states for this session, when MCP is enabled. */
  readonly mcpStatus?: McpStatusSnapshot;
  /** Resolves once configured MCP servers finish their initial or reloaded connect attempt (or timeout). */
  waitForMcp?(timeoutMs?: number): Promise<McpStatusSnapshot>;
  /** Settles the run, lets extensions shut down (MCP connections and stdio servers), then frees the session. */
  dispose(): Promise<void>;
}

export class NoModelError extends Error {}

/**
 * Points pi's own agent dir at dir. pi keeps the MCP config, mcp.log, MCP OAuth tokens, crash logs and
 * managed tool binaries there, and reads it from `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`, where
 * APP_NAME is piConfig.name: "rho" in the binary (pkg/package.json), "pi" under bun test. Both are set,
 * and pi's own answer is checked, so a renamed variable fails at startup instead of using ~/.rho/agent.
 */
export function setPiAgentDir(dir: string): void {
  process.env.RHO_CODING_AGENT_DIR = dir;
  process.env.PI_CODING_AGENT_DIR = dir;
  const used = getAgentDir();
  if (resolve(used) !== resolve(dir)) throw new Error(`pi uses ${used} as its agent dir instead of ${dir}; its agent-dir variable has changed`);
}

/** The part of pi's AgentSession that closing it needs. */
export interface ClosableSession {
  abort(): Promise<void>;
  readonly extensionRunner: { hasHandlers(type: string): boolean; emit(event: SessionShutdownEvent): Promise<unknown> } | undefined;
  dispose(): void;
}

/**
 * Closes a session the way pi's own runtime does on quit (AgentSessionRuntime.dispose): settle the run,
 * emit session_shutdown so extensions clean up, then dispose. The model runtime's credential writes are
 * shared by all sessions; serve settles them once before exit.
 */
export async function closeSession(session: ClosableSession): Promise<void> {
  try {
    await session.abort();
    const runner = session.extensionRunner;
    if (runner?.hasHandlers("session_shutdown")) await runner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    session.dispose();
  }
}

export interface OpenAgentOptions {
  agentDir: string;
  /** The .env beside config.toml, named in "no credentials" errors. */
  envFile: string;
  workspace: string;
  sessionDir: string;
  timezone: string;
  runtime: ModelRuntime;
  model: ModelRef;
  compactModel: ModelRef;
  sessionFile?: string;
  ephemeral?: boolean;
  customTools?: ToolDefinition[];
  /** Every tool call goes through it before it runs; there is no session without one. A vetting session ignores it and uses its own. */
  approval: ApprovalHook;
  /** Variable names the agent's shell must not see (secrets from .env, provider keys, platform tokens). */
  hiddenEnv: HiddenEnv;
  /**
   * Loads the owner's SOUL.md into the prompt: main, detached and cron sessions do; subagents, installs and upkeep do
   * not. It is read at the session's first run, after a compaction and on reload, so an edit shows in a new session
   * or after /refresh.
   */
  soul?: boolean;
  /** The session's memory snapshot; refreshed at the session's first run, after a compaction, and after an idle gap. */
  memory?: {
    snap: Snapshots;
    idleRefreshMinutes: number;
    /** The nudge thresholds; the agent counts its own turns and minutes, so the reminder is real state. */
    nudge?: { everyTurns: number; everyMinutes: number };
  };
  /** The session's plan, read per prompt build so it rides compactions; absent when there is none. */
  plan?: () => PlanStep[] | undefined;
  /** The session's active `/goal`, read per prompt build so it rides compactions and restarts. */
  goal?: () => GoalPromptInfo | undefined;
  /** True for a subagent's session: the prompt says its final message is its report, and no nudge is shown. */
  subagent?: boolean;
  /** On-demand list of live subagents belonging to a parent session, injected only when non-empty. */
  liveSubagents?: () => LiveSubagentInfo[];
  /**
   * An install subagent session: its tools are staging-confined `read`, `ls`, `grep`, `find`,
   * plus `stageTool` and `searchTools` (`web_search`, `web_fetch`), with no bash, write, edit, MCP, or memory.
   */
  install?: { stagingDir: string; stageTool?: ToolDefinition; searchTools?: ToolDefinition[] };
  /** Disables MCP extension and servers (used for the startup probe). */
  noMcp?: boolean;
  /** Built-in nightly upkeep session: restricted to read, write, edit, and memory_status only. */
  upkeep?: boolean;
  /** Throwaway `/btw` session: in-memory snapshot of system prompt + messages, read-only tools only. */
  btw?: { systemPrompt: string; messages: readonly unknown[]; searchTools?: ToolDefinition[] };
  /** How long a run's first prompt waits for MCP servers still connecting; default 5000. */
  mcpWaitMs?: number;
  /** Environment base for resolving MCP server env/headers (defaults to `process.env`). */
  mcpEnv?: Record<string, string | undefined>;
  /** Records every model call (turns, retries, compactions) into the usage ledger. */
  usage?: OpenAgentUsage;
}

const refString = (r: ModelRef) => `${r.provider}/${r.model}`;

// pi's DEFAULT_THINKING_LEVEL (dist/core/defaults.js), which its package does not export; check:pi watches it.
const PI_DEFAULT_THINKING_LEVEL = "medium";

function resolveModel(runtime: ModelRuntime, ref: ModelRef, envFile: string) {
  const fail = (reason: string) =>
    new NoModelError(`No usable model for ${refString(ref)}: ${reason}. Run rho setup or set the provider's API key in ${envFile}.`);
  let model;
  try {
    model = findModel(runtime, ref);
  } catch (e) {
    throw fail((e as Error).message);
  }
  if (!runtime.getProviderAuthStatus(ref.provider).configured) throw fail(`no credentials for provider ${ref.provider}`);
  return model;
}

/** Why a session could not use ref (an unknown model or a provider without credentials), or undefined when it can. */
export function modelProblem(runtime: ModelRuntime, ref: ModelRef, envFile: string): string | undefined {
  try {
    resolveModel(runtime, ref, envFile);
    return undefined;
  } catch (e) {
    return (e as Error).message;
  }
}

/** A tool result as text: pi hands back content parts or a string. */
function toolResultText(result: unknown): string {
  if (typeof result === "string") return result;
  if (result && typeof result === "object" && "content" in result) {
    const c = (result as { content: unknown }).content;
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((p) => (p && typeof p === "object" && "text" in p ? String((p as { text: unknown }).text) : "")).join(" ");
  }
  try {
    return JSON.stringify(result ?? "");
  } catch {
    return "";
  }
}

/** Every install subagent tool runs; every other tool name is denied cleanly. */
export function installApproval(names: readonly string[]): ApprovalHook {
  return {
    check: async (call) =>
      names.includes(call.tool) ? { allow: true } : { allow: false, why: `${call.tool} is not an install tool`, endRun: false },
  };
}

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Keeps only skills whose file lives inside `<agentDir>/skills` (by resolved path) and drops diagnostics for anything outside it. */
export function ownSkills<T extends { skills: { filePath: string }[]; diagnostics: { path?: string }[] }>(base: T, agentDir: string): T {
  const root = real(join(agentDir, "skills"));
  const inside = (p: string) => {
    const r = real(p);
    return r === root || r.startsWith(`${root}${sep}`);
  };
  return {
    ...base,
    skills: base.skills.filter((s) => inside(s.filePath)),
    diagnostics: base.diagnostics.filter((d) => d.path === undefined || inside(d.path)),
  };
}

/** Seeds a throwaway in-memory pi SessionManager with cloned parent messages for `/btw`. */
function seedBtwSessionManager(sm: SessionManager, messages: readonly unknown[]): void {
  for (const raw of messages) {
    if (!raw || typeof raw !== "object" || !("role" in raw)) continue;
    const msg = raw as Record<string, unknown>;
    if (msg.role === "compactionSummary" && typeof msg.summary === "string") {
      if (sm.getEntryCount() === 0) {
        sm.appendCompaction(msg.summary, null, typeof msg.tokensBefore === "number" ? msg.tokensBefore : 0);
      } else {
        sm.appendCustomMessageEntry("compactionSummary", `Earlier conversation summary:\n${msg.summary}`, false);
      }
      continue;
    }
    if (msg.role === "branchSummary" && typeof msg.summary === "string") {
      sm.appendCustomMessageEntry("branchSummary", `Branch summary:\n${msg.summary}`, false);
      continue;
    }
    if (msg.role === "custom" && typeof msg.customType === "string") {
      sm.appendCustomMessageEntry(
        msg.customType,
        msg.content as Parameters<SessionManager["appendCustomMessageEntry"]>[1],
        Boolean(msg.display),
        msg.details,
      );
      continue;
    }
    if (msg.role === "user" || msg.role === "assistant" || msg.role === "toolResult" || msg.role === "bashExecution") {
      sm.appendMessage(msg as unknown as Parameters<SessionManager["appendMessage"]>[0]);
    }
  }
}

export async function openAgent(o: OpenAgentOptions): Promise<Agent> {
  const model = resolveModel(o.runtime, o.model, o.envFile);
  const usageCtx = () => (typeof o.usage!.context === "function" ? o.usage!.context() : o.usage!.context);
  let extensionCompacted = false;
  const onCompact = (cModel: Model<any>, result: CompactionResult) => {
    extensionCompacted = true;
    if (!o.usage || !result.usage) return;
    const c = usageCtx();
    o.usage.record({
      provider: cModel.provider,
      model: cModel.id,
      source: "compaction",
      role: "compact",
      sessionId: c.sessionId ?? null,
      cronEntryId: c.cronEntryId ?? null,
      runId: c.runId ?? null,
      usage: result.usage,
      modelPricing: cModel,
    });
  };

  // The workspace is where the agent writes: nothing in it (<workspace>/.pi extensions, skills, prompts,
  // settings) may become code or instructions at the next session. Of pi's skill locations only `<agentDir>/skills`
  // is kept via `skillsOverride`; pi's user-global `~/.agents/skills` (shared with other agents) is dropped.
  const settingsManager = SettingsManager.create(o.workspace, o.agentDir, { projectTrusted: false });
  const installReaders = o.install ? readerTools(o.install.stagingDir) : undefined;
  const installCustomTools = installReaders
    ? [
      ...installReaders,
      ...(o.install!.stageTool ? [o.install!.stageTool] : []),
      ...(o.install!.searchTools ?? []),
    ]
    : undefined;
  const installNames = installCustomTools?.map((t) => t.name) ?? [];
  const mcpWaitMs = o.mcpWaitMs ?? 5000;
  const mcpTracker = !o.install && !o.upkeep && !o.btw && !o.noMcp ? new McpStatusTracker({ envFile: o.envFile, env: o.mcpEnv }) : undefined;
  const btwCustomTools = o.btw?.searchTools ?? [];
  const btwToolNames = ["read", "grep", "find", "ls", ...btwCustomTools.map((t) => t.name)];
  const resourceLoader = new DefaultResourceLoader({
    cwd: o.workspace,
    agentDir: o.agentDir,
    settingsManager,
    noContextFiles: true,
    // Install, upkeep, and /btw sessions load nothing from the agent dir: no extensions, skills, or prompt templates.
    ...(o.install || o.upkeep || o.btw
      ? { noExtensions: true, noSkills: true, noPromptTemplates: true }
      : { skillsOverride: (base) => ownSkills(base, o.agentDir) }),
    systemPromptOverride: () => RHO_SYSTEM_PROMPT,
    appendSystemPromptOverride: () => [],
    extensionFactories: o.install
      ? [clockExtension(o.timezone), approvalExtension(installApproval(installNames))]
      : o.btw
        ? [btwPromptExtension(o.btw.systemPrompt), approvalExtension(o.approval)]
      : o.upkeep
        ? [
          clockExtension(o.timezone),
          ...(o.memory ? [memoryExtension(o.memory.snap)] : []),
          compactRoleExtension(o.runtime, o.compactModel, undefined, onCompact),
          approvalExtension(o.approval),
        ]
      : [
      clockExtension(o.timezone),
      skillsDirExtension(o.agentDir),
      // Before memory: the owner's own voice comes ahead of rho's notes.
      ...(o.soul ? [soulExtension(() => soulText)] : []),
      ...(mcpTracker ? [mcpHintExtension(() => mcpTracker.snapshot().servers.length > 0)] : []),
      // A subagent gets the memory section but no nudge: it is not the owner's conversation.
      ...(o.memory
        ? [memoryExtension(o.memory.snap, !o.subagent && o.memory.nudge
          ? {
            // Turns and minutes since the last nudge: the counters this session actually knows.
            nudge: () => {
              const line = nudgeLine({
                turnsSinceLast: turnsSinceNudge, minutesSinceLast: (Date.now() - nudgedAt) / 60_000, settings: o.memory!.nudge!,
              });
              // Showing it resets both counters, so the next one is another threshold away.
              if (line) { turnsSinceNudge = 0; nudgedAt = Date.now(); }
              return line;
            },
          }
          : {})]
        : []),
      ...(o.plan ? [planExtension(o.plan)] : []),
      ...(o.goal ? [goalExtension(o.goal)] : []),
      ...(o.subagent ? [subagentExtension()] : []),
      ...(o.liveSubagents ? [liveSubagentsExtension(o.liveSubagents)] : []),
      compactRoleExtension(o.runtime, o.compactModel, undefined, onCompact),
      ...(mcpTracker
        ? [
          createCodemodeExtension(),
          createToolSearchExtension(),
          createMcpExtension({
            // rho waits for the servers itself (below); pi's own wait is just slack for tool registration.
            startupWaitMs: Math.min(mcpWaitMs, 1000),
            loadConfig: () => {
              const loaded = loadRhoMcpConfig(o.agentDir);
              mcpTracker.beginSession(loaded);
              return loaded;
            },
            createTransport: (entry, cwd, authProvider) => mcpTracker.wrapTransport(entry, cwd, authProvider),
          }),
        ]
        : []),
      // Last, so MCP's own tool_call handler registers late tools first.
      approvalExtension(o.approval),
    ],
  });
  await resourceLoader.reload();

  const sessionManager = o.ephemeral || o.btw
    ? SessionManager.inMemory(o.workspace)
    : o.sessionFile && existsSync(o.sessionFile)
      ? SessionManager.open(o.sessionFile, o.sessionDir)
      : SessionManager.create(o.workspace, o.sessionDir);
  if (o.btw) seedBtwSessionManager(sessionManager, o.btw.messages);

  const { session } = await createAgentSession({
    cwd: o.workspace,
    agentDir: o.agentDir,
    modelRuntime: o.runtime,
    model,
    resourceLoader,
    sessionManager,
    settingsManager,
    // A custom tool named bash replaces pi's own: this one runs commands without the secrets in its environment.
    // An install subagent's readers replace pi's read, ls, grep and find, plus stage and search tools, with no bash/write/edit.
    ...(installCustomTools
      ? { customTools: installCustomTools, tools: installNames }
      : o.btw
        ? { customTools: btwCustomTools, tools: btwToolNames }
      : o.upkeep
        ? {
          customTools: o.customTools ?? [],
          tools: ["read", "write", "edit", ...(o.customTools ?? []).map((t) => t.name)],
        }
        : {
          tools: ["+ls", "+grep", "+find"],
          customTools: [
            agentBashTool(o.workspace, o.hiddenEnv, { commandPrefix: settingsManager.getShellCommandPrefix(), shellPath: settingsManager.getShellPath() }, o.agentDir),
            ...(o.customTools ?? []),
          ],
        }),
  });
  // The thinking level follows the ref: its own level, else the one pi gives the model when none is asked for.
  // pi alone would keep the previous level across a model switch (/model x:high, then /model reset).
  const levelFor = (ref: ModelRef) =>
    ref.level ?? settingsManager.getModelThinkingLevel(ref.provider, ref.model) ?? settingsManager.getDefaultThinkingLevel() ?? PI_DEFAULT_THINKING_LEVEL;
  session.setThinkingLevel(levelFor(o.model));
  // Passing an onError handler also gives pi a binding so session.reload() runs session_start again.
  await session.bindExtensions({
    onError: (err) => log.warn(`extension ${err.extensionPath} error in ${err.event}: ${err.error}`),
  });
  // The first prompt() takes the memory snapshot; a later one after an idle gap takes it again.
  let firstRun = false;
  // SOUL.md as this session sees it: read at the first run, after a compaction, and on reload.
  let soulText: string | undefined;
  let soulTaken = false;
  const takeSoul = () => {
    soulTaken = true;
    const r = readSoul(o.agentDir);
    soulText = r.kind === "loaded" ? soulSection(o.agentDir, r.text) : undefined;
  };
  let lastRunAt = Date.now();
  // The first run, and the first after a reload, waits (bounded) for MCP servers still connecting, so their tools are there on turn 1.
  let mcpWaitDue = true;
  // The nudge's own state: how many turns and how long since it was last shown.
  let turnsSinceNudge = 0;
  let nudgedAt = Date.now();

  const unsubUsage = o.usage
    ? session.subscribe((ev) => {
        if (ev.type === "message_end" && ev.message.role === "assistant" && ev.message.usage) {
          const msg = ev.message;
          const c = usageCtx();
          o.usage!.record({
            provider: msg.provider,
            model: msg.model,
            source: c.source,
            role: c.role ?? null,
            sessionId: c.sessionId ?? null,
            cronEntryId: c.cronEntryId ?? null,
            runId: c.runId ?? null,
            usage: msg.usage,
            modelPricing: o.runtime.getModel(msg.provider, msg.model),
          });
        } else if (ev.type === "compaction_start") {
          extensionCompacted = false;
        } else if (ev.type === "compaction_end") {
          const usedExt = extensionCompacted;
          extensionCompacted = false;
          if (!usedExt && ev.result?.usage) {
            const m = session.model ?? model;
            const c = usageCtx();
            const isCompactModel = m.provider === o.compactModel.provider && m.id === o.compactModel.model;
            o.usage!.record({
              provider: m.provider,
              model: m.id,
              source: "compaction",
              role: isCompactModel ? "compact" : (c.role ?? null),
              sessionId: c.sessionId ?? null,
              cronEntryId: c.cronEntryId ?? null,
              runId: c.runId ?? null,
              usage: ev.result.usage,
              modelPricing: m,
            });
          }
        }
      })
    : undefined;

  return {
    get sessionFile() { return session.sessionFile; },
    get isStreaming() { return session.isStreaming; },
    get modelRef() { return session.model ? `${session.model.provider}/${session.model.id}` : refString(o.model); },
    async prompt(text, images, events) {
      if (o.soul && !soulTaken) takeSoul();
      // The memory snapshot is refreshed at the session's first run and after an idle gap, never mid-run.
      if (o.memory) {
        if (!firstRun) { firstRun = true; o.memory.snap.refresh("start"); }
        else if (o.memory.idleRefreshMinutes > 0 && Date.now() - lastRunAt > o.memory.idleRefreshMinutes * 60_000) {
          o.memory.snap.refresh("idle");
        }
        lastRunAt = Date.now();
      }
      if (mcpWaitDue && mcpTracker) {
        mcpWaitDue = false;
        await mcpTracker.waitForSettled(mcpWaitMs);
      }
      let turn = 0;
      const assistantMessages: RunMessage[] = [];
      const toolArgs = new Map<string, unknown>();
      const unsubscribe = session.subscribe((ev) => {
        if (ev.type === "turn_end") { events?.onTurnEnd?.(++turn); turnsSinceNudge++; }
        else if (ev.type === "tool_execution_start") {
          events?.onToolStart?.(ev.toolName, ev.args);
          toolArgs.set(ev.toolCallId ?? ev.toolName, ev.args);
        } else if (ev.type === "tool_execution_end") {
          const key = ev.toolCallId ?? ev.toolName;
          let args: unknown;
          if (toolArgs.has(key)) {
            args = toolArgs.get(key);
            toolArgs.delete(key);
          } else if (toolArgs.has(ev.toolName)) {
            args = toolArgs.get(ev.toolName);
            toolArgs.delete(ev.toolName);
          }
          events?.onToolEnd?.(ev.toolName, args, toolResultText(ev.result), ev.isError);
        }
        else if (ev.type === "auto_retry_start") {
          log.warn(`retrying model call (${ev.attempt}/${ev.maxAttempts}) in ${ev.delayMs}ms: ${ev.errorMessage}`, "agent");
        } else if (ev.type === "auto_retry_end" && !ev.success) {
          log.warn(`model auto-retry exhausted (${ev.attempt}): ${ev.finalError ?? "failed"}`, "agent");
        } else if (ev.type === "message_end" && ev.message.role === "assistant") assistantMessages.push(ev.message as RunMessage);
      });
      try {
        // rho owns the chat commands (ADR 0001): pi's extension commands such as /mcp, prompt templates and skills stay text.
        await session.prompt(text, { expandPromptTemplates: false, ...(images ? { images } : {}) });
      } finally {
        unsubscribe();
      }
      return { assistantMessages };
    },
    async steer(text, images) { await session.steer(text, images); },
    abort: () => session.abort(),
    async setModel(ref) {
      await session.setModel(resolveModel(o.runtime, ref, o.envFile));
      session.setThinkingLevel(levelFor(ref));
    },
    contextTokens: () => session.getContextUsage()?.tokens ?? null,
    contextWindow: () => session.getContextUsage()?.contextWindow ?? session.model?.contextWindow ?? null,
    contextSnapshot: (fallbackWindow) => snapshotFromSession(session, fallbackWindow),
    btwSnapshot: () => btwSnapshotFromSession(session, o.model),
    async compact() {
      await session.compact();
      o.memory?.snap.refresh("compact");
      if (o.soul) takeSoul();
    },
    reload: async () => {
      try {
        mcpTracker?.beginReload();
        mcpWaitDue = true;
        if (o.soul) takeSoul();
        o.memory?.snap.refresh("reload");
        await session.reload();
      } finally {
        mcpTracker?.endReload();
      }
    },
    ...(mcpTracker
      ? {
        get mcpStatus() { return mcpTracker.snapshot(); },
        waitForMcp: (timeoutMs?: number) => mcpTracker.waitForSettled(timeoutMs),
      }
      : {}),
    dispose: async () => { unsubUsage?.(); mcpTracker?.dispose(); await closeSession(session); },
  };
}
