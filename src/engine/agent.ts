import type { ImageContent } from "@earendil-works/pi-ai";
import {
  createAgentSession, createCodemodeExtension, createMcpExtension, createToolSearchExtension,
  DefaultResourceLoader, SessionManager, SettingsManager,
  type ModelRuntime, type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname } from "node:path";
import type { ModelRef } from "../models/ref.ts";
import { findModel } from "../models/runtime.ts";
import { clockExtension, compactRoleExtension } from "./extensions.ts";
import { RHO_SYSTEM_PROMPT } from "./prompt.ts";

export interface RunEvents {
  onTurnEnd?(turn: number): void;
  onToolStart?(tool: string, args: unknown): void;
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
  compact(): Promise<void>;
  dispose(): void;
}

export class NoModelError extends Error {}

export interface OpenAgentOptions {
  agentDir: string;
  workspace: string;
  sessionDir: string;
  timezone: string;
  runtime: ModelRuntime;
  model: ModelRef;
  compactModel: ModelRef;
  sessionFile?: string;
  ephemeral?: boolean;
  customTools?: ToolDefinition[];
}

const refString = (r: ModelRef) => `${r.provider}/${r.model}`;

function resolveModel(runtime: ModelRuntime, ref: ModelRef, agentDir: string) {
  const fail = (reason: string) =>
    new NoModelError(`No usable model for ${refString(ref)}: ${reason}. Run rho setup or set the provider's API key in ${dirname(agentDir)}/.env.`);
  let model;
  try {
    model = findModel(runtime, ref);
  } catch (e) {
    throw fail((e as Error).message);
  }
  if (!runtime.getProviderAuthStatus(ref.provider).configured) throw fail(`no credentials for provider ${ref.provider}`);
  return model;
}

export async function openAgent(o: OpenAgentOptions): Promise<Agent> {
  const model = resolveModel(o.runtime, o.model, o.agentDir);

  const resourceLoader = new DefaultResourceLoader({
    cwd: o.workspace,
    agentDir: o.agentDir,
    noContextFiles: true,
    systemPromptOverride: () => RHO_SYSTEM_PROMPT,
    appendSystemPromptOverride: () => [],
    extensionFactories: [
      clockExtension(o.timezone),
      compactRoleExtension(o.runtime, o.compactModel),
      createCodemodeExtension(),
      createToolSearchExtension(),
      createMcpExtension(),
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
    settingsManager: SettingsManager.create(o.workspace, o.agentDir),
    customTools: o.customTools,
  });
  if (o.model.level) session.setThinkingLevel(o.model.level);
  await session.bindExtensions({});

  return {
    get sessionFile() { return session.sessionFile; },
    get isStreaming() { return session.isStreaming; },
    get modelRef() { return session.model ? `${session.model.provider}/${session.model.id}` : refString(o.model); },
    async prompt(text, images, events) {
      let turn = 0;
      const assistantMessages: RunMessage[] = [];
      const unsubscribe = session.subscribe((ev) => {
        if (ev.type === "turn_end") events?.onTurnEnd?.(++turn);
        else if (ev.type === "tool_execution_start") events?.onToolStart?.(ev.toolName, ev.args);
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
      await session.setModel(resolveModel(o.runtime, ref, o.agentDir));
      if (ref.level) session.setThinkingLevel(ref.level);
    },
    contextTokens: () => session.getContextUsage()?.tokens ?? null,
    async compact() { await session.compact(); },
    dispose: () => session.dispose(),
  };
}
