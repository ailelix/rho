import type { ImageContent } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager,
  type ModelRuntime, type SessionShutdownEvent, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ModelRef } from "../models/ref.ts";
import { findModel } from "../models/runtime.ts";
import { approvalExtension, clockExtension, compactRoleExtension, memoryExtension, planExtension, skillsDirExtension, subagentExtension, type ApprovalHook } from "./extensions.ts";
import type { Snapshots } from "../memory/snapshot.ts";
import type { PlanStep } from "../store/db.ts";
import { nudgeLine } from "../memory/nudge.ts";
import { vetTools } from "../install/vet-tools.ts";
import { agentBashTool, type HiddenEnv } from "./shell.ts";
import { RHO_SYSTEM_PROMPT } from "./prompt.ts";

export interface RunEvents {
  onTurnEnd?(turn: number): void;
  onToolStart?(tool: string, args: unknown): void;
  /** The tool's result as text, for a caller that needs to see what the run actually did (reflect). */
  onToolEnd?(tool: string, args: unknown, result: string): void;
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
  compact(): Promise<void>;
  /** Reloads skills and reconnects MCP servers (pi's AgentSession.reload). */
  reload(): Promise<void>;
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
  /** Variable names the agent's shell must not see (secrets from .env, provider keys, the Discord token). */
  hiddenEnv: HiddenEnv;
  /** The session's memory snapshot; refreshed at the session's first run, after a compaction, and after an idle gap. */
  memory?: {
    snap: Snapshots;
    idleRefreshMinutes: number;
    /** The nudge thresholds; the agent counts its own turns and minutes, so the reminder is real state. */
    nudge?: { everyTurns: number; everyMinutes: number };
  };
  /** The session's plan, read per prompt build so it rides compactions; absent when there is none. */
  plan?: () => PlanStep[] | undefined;
  /** True for a subagent's session: the prompt says its final message is its report, and no nudge is shown. */
  subagent?: boolean;
  /**
   * A vetting session: its tools are exactly read, ls, grep and find, bound to stagingDir, and it has no pi
   * built-ins, no MCP, no extensions beyond approval and clock, no memory, plan or recall, and no custom tools.
   */
  vetting?: { stagingDir: string };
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

/** A vetting session's own approval, whatever the caller gave: exactly the vetting tools run, every other name is denied. */
export function vettingApproval(names: readonly string[]): ApprovalHook {
  return {
    check: async (call) =>
      names.includes(call.tool) ? { allow: true } : { allow: false, why: `${call.tool} is not a vetting tool`, endRun: false },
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

export async function openAgent(o: OpenAgentOptions): Promise<Agent> {
  const model = resolveModel(o.runtime, o.model, o.envFile);

  // The workspace is where the agent writes: nothing in it (<workspace>/.pi extensions, skills, prompts,
  // settings) may become code or instructions at the next session. Of pi's skill locations only `<agentDir>/skills`
  // is kept via `skillsOverride`; pi's user-global `~/.agents/skills` (shared with other agents) is dropped.
  const settingsManager = SettingsManager.create(o.workspace, o.agentDir, { projectTrusted: false });
  const vetting = o.vetting ? vetTools(o.vetting.stagingDir) : undefined;
  const vetNames = vetting?.map((t) => t.name) ?? [];
  const resourceLoader = new DefaultResourceLoader({
    cwd: o.workspace,
    agentDir: o.agentDir,
    settingsManager,
    noContextFiles: true,
    // A vetting session loads nothing from the agent dir: no extensions or packages, skills or prompt templates.
    ...(o.vetting
      ? { noExtensions: true, noSkills: true, noPromptTemplates: true }
      : { skillsOverride: (base) => ownSkills(base, o.agentDir) }),
    systemPromptOverride: () => RHO_SYSTEM_PROMPT,
    appendSystemPromptOverride: () => [],
    extensionFactories: o.vetting
      ? [clockExtension(o.timezone), approvalExtension(vettingApproval(vetNames))]
      : [
      clockExtension(o.timezone),
      skillsDirExtension(o.agentDir),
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
      ...(o.subagent ? [subagentExtension()] : []),
      compactRoleExtension(o.runtime, o.compactModel),
      createCodemodeExtension(),
      createToolSearchExtension(),
      createMcpExtension(),
      // Last, so MCP's own tool_call handler registers late tools first.
      approvalExtension(o.approval),
    ],
  });
  await resourceLoader.reload();

  const sessionManager = o.ephemeral
    ? SessionManager.inMemory(o.workspace)
    : o.sessionFile && existsSync(o.sessionFile)
      ? SessionManager.open(o.sessionFile, o.sessionDir)
      : SessionManager.create(o.workspace, o.sessionDir);

  const { session } = await createAgentSession({
    cwd: o.workspace,
    agentDir: o.agentDir,
    modelRuntime: o.runtime,
    model,
    resourceLoader,
    sessionManager,
    settingsManager,
    // A custom tool named bash replaces pi's own: this one runs commands without the secrets in its environment.
    // A vetting session's four tools replace pi's read, ls, grep and find by name, and `tools` allows only those.
    ...(vetting
      ? { customTools: vetting, tools: vetNames }
      : {
        customTools: [
          agentBashTool(o.workspace, o.hiddenEnv, { commandPrefix: settingsManager.getShellCommandPrefix(), shellPath: settingsManager.getShellPath() }),
          ...(o.customTools ?? []),
        ],
      }),
  });
  // The thinking level follows the ref: its own level, else the one pi gives the model when none is asked for.
  // pi alone would keep the previous level across a model switch (/model x:high, then /model reset).
  const levelFor = (ref: ModelRef) =>
    ref.level ?? settingsManager.getModelThinkingLevel(ref.provider, ref.model) ?? settingsManager.getDefaultThinkingLevel() ?? PI_DEFAULT_THINKING_LEVEL;
  session.setThinkingLevel(levelFor(o.model));
  await session.bindExtensions({});
  // The first prompt() takes the memory snapshot; a later one after an idle gap takes it again.
  let firstRun = false;
  let lastRunAt = Date.now();
  // The nudge's own state: how many turns and how long since it was last shown.
  let turnsSinceNudge = 0;
  let nudgedAt = Date.now();

  return {
    get sessionFile() { return session.sessionFile; },
    get isStreaming() { return session.isStreaming; },
    get modelRef() { return session.model ? `${session.model.provider}/${session.model.id}` : refString(o.model); },
    async prompt(text, images, events) {
      // The memory snapshot is refreshed at the session's first run and after an idle gap, never mid-run.
      if (o.memory) {
        if (!firstRun) { firstRun = true; o.memory.snap.refresh("start"); }
        else if (o.memory.idleRefreshMinutes > 0 && Date.now() - lastRunAt > o.memory.idleRefreshMinutes * 60_000) {
          o.memory.snap.refresh("idle");
        }
        lastRunAt = Date.now();
      }
      let turn = 0;
      const assistantMessages: RunMessage[] = [];
      const toolArgs = new Map<string, unknown>();
      const unsubscribe = session.subscribe((ev) => {
        if (ev.type === "turn_end") { events?.onTurnEnd?.(++turn); turnsSinceNudge++; }
        else if (ev.type === "tool_execution_start") {
          events?.onToolStart?.(ev.toolName, ev.args);
          toolArgs.set(ev.toolName, ev.args);
        } else if (ev.type === "tool_execution_end") {
          events?.onToolEnd?.(ev.toolName, toolArgs.get(ev.toolName), toolResultText(ev.result));
        }
        else if (ev.type === "message_end" && ev.message.role === "assistant") assistantMessages.push(ev.message as RunMessage);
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
    async compact() {
      await session.compact();
      o.memory?.snap.refresh("compact");
    },
    reload: () => session.reload(),
    dispose: () => closeSession(session),
  };
}
