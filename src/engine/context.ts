import { getCurrentSystemMessage, getSystemMessageText, type TranscriptMessages } from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS, type ModelRef, type ThinkingLevel } from "../models/ref.ts";
import { compactCount } from "../utils/visible.ts";

/** Pi's own system prompt sections; everything else comes from rho extensions (soul, memory, plan, or other). */
const PI_SYSTEM_SECTIONS = new Set([
  "content",
  "preamble",
  "tools",
  "rules",
  "docs",
  "addendum",
  "project_context",
  "skills",
  "cwd",
  "mcp_servers",
]);

export interface ContextToolInput {
  name: string;
  description?: string;
  parameters?: unknown;
  namespace?: { name: string; aliases?: readonly string[] };
}

export interface ContextSnapshot {
  /** Real context total from pi's getContextUsage(); null right after compaction until the next reply. */
  tokens: number | null;
  /** Model context window; null when unknown. */
  contextWindow: number | null;
  /** Active system prompt sections keyed by section name. */
  systemSections: Record<string, string>;
  /** Active tool definitions declared to the model. */
  activeTools: ContextToolInput[];
  /** Number of inactive deferred/codemode tools not sent to the model. */
  deferredTools: number;
  /** Current messages in the session context. */
  messages: readonly unknown[];
}

export interface ContextBreakdown {
  tokens: number | null;
  contextWindow: number | null;
  compactAt: number;
  systemPrompt: { total: number; base: number; soul: number; memory: number; plan: number; other: number };
  tools: { total: number; builtIn: number; mcp: { server: string; tokens: number }[]; deferred: number };
  messages: { total: number; you: number; rho: number; toolResults: number; summary: number };
  estimatedTotal: number;
}

export interface ContextToolInfo {
  name: string;
  description?: string;
  parameters?: unknown;
  exposure?: string;
  namespace?: { name: string; aliases?: readonly string[] };
}

export interface ContextSessionLike {
  getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  model?: { provider?: string; id?: string; contextWindow?: number } | undefined;
  thinkingLevel?: string | undefined;
  systemPrompt: string;
  messages: readonly unknown[];
  sessionManager?: { buildSessionProjection(): { messages: readonly unknown[] } };
  state: { tools: readonly { name: string; description?: string; parameters?: unknown }[] };
  getAllTools(): readonly ContextToolInfo[];
}

export interface BtwSnapshot {
  /** Full rendered system prompt of the parent session. */
  systemPrompt: string;
  /** Cloned non-system messages with any in-flight tool calls closed so providers accept the transcript. */
  messages: unknown[];
  /** Current model of the parent session. */
  model: ModelRef;
}

const RUNNING_TOOL_PLACEHOLDER = "This tool call is still running in the main session.";

/** Captures a non-mutating snapshot of the session's system prompt, messages, and current model for `/btw`. */
export function btwSnapshotFromSession(session: ContextSessionLike, fallbackModel: ModelRef): BtwSnapshot {
  const sysMsg = getCurrentSystemMessage(session.messages as TranscriptMessages);
  const sysText = sysMsg ? getSystemMessageText(sysMsg) : "";
  const systemPrompt = sysText || session.systemPrompt;

  const raw = session.sessionManager ? session.sessionManager.buildSessionProjection().messages : session.messages;
  const messages: unknown[] = [];
  const pending = new Map<string, string>();
  const flushPending = () => {
    if (pending.size === 0) return;
    const now = Date.now();
    for (const [toolCallId, toolName] of pending) {
      messages.push({
        role: "toolResult",
        toolCallId,
        toolName,
        content: [{ type: "text", text: RUNNING_TOOL_PLACEHOLDER }],
        isError: true,
        timestamp: now,
      });
    }
    pending.clear();
  };

  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || !("role" in entry)) continue;
    const msg = structuredClone(entry) as Record<string, unknown>;
    if (msg.role === "system") continue;
    if (msg.role !== "toolResult") flushPending();
    messages.push(msg);
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "toolCall" &&
          typeof (block as { id?: unknown }).id === "string" &&
          typeof (block as { name?: unknown }).name === "string"
        ) {
          pending.set((block as { id: string }).id, (block as { name: string }).name);
        }
      }
    } else if (msg.role === "toolResult" && typeof msg.toolCallId === "string") {
      pending.delete(msg.toolCallId);
    }
  }
  flushPending();

  const level =
    session.thinkingLevel && (THINKING_LEVELS as readonly string[]).includes(session.thinkingLevel)
      ? (session.thinkingLevel as ThinkingLevel)
      : undefined;
  const model: ModelRef =
    session.model?.provider && session.model?.id
      ? { provider: session.model.provider, model: session.model.id, ...(level ? { level } : {}) }
      : fallbackModel;

  return { systemPrompt, messages, model };
}

const tokensFromChars = (chars: number): number => (chars > 0 ? Math.ceil(chars / 4) : 0);

/** Extracts a non-mutating snapshot of pi's live context state so `/context` never disturbs a running run. */
export function snapshotFromSession(session: ContextSessionLike, fallbackWindow?: number | null): ContextSnapshot {
  const usage = session.getContextUsage();
  const tokens = usage ? usage.tokens : null;
  const modelWindow = session.model?.contextWindow;
  const contextWindow =
    usage?.contextWindow ??
    (modelWindow && modelWindow > 0 ? modelWindow : null) ??
    (fallbackWindow && fallbackWindow > 0 ? fallbackWindow : null);

  const systemSections: Record<string, string> = {};
  const sysMsg = getCurrentSystemMessage(session.messages as TranscriptMessages);
  if (sysMsg) {
    if (typeof sysMsg.content === "string" && sysMsg.content.length > 0) {
      systemSections.content = sysMsg.content;
    }
    for (const [name, text] of Object.entries(sysMsg.sections ?? {})) {
      if (typeof text === "string" && text.length > 0) systemSections[name] = text;
    }
  } else if (session.systemPrompt) {
    // Before the first run writes a system message into the transcript, pi only holds the base prompt.
    systemSections.preamble = session.systemPrompt;
  }

  const allTools = session.getAllTools();
  const byName = new Map(allTools.map((t) => [t.name, t]));
  const activeNames = new Set<string>();
  const activeTools: ContextToolInput[] = [];
  for (const tool of session.state.tools) {
    activeNames.add(tool.name);
    const info = byName.get(tool.name);
    activeTools.push({
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? {},
      ...(info?.namespace ? { namespace: info.namespace } : {}),
    });
  }

  let deferredTools = 0;
  for (const info of allTools) {
    if (activeNames.has(info.name)) continue;
    if (info.exposure === "deferred" || info.exposure === "codemode") deferredTools++;
  }

  return {
    tokens,
    contextWindow,
    systemSections,
    activeTools,
    deferredTools,
    messages: session.messages,
  };
}

function mcpServerName(tool: ContextToolInput): string | undefined {
  if (tool.namespace?.name.startsWith("mcp__") && tool.namespace.name.length > 5) {
    return tool.namespace.aliases?.[0] || tool.namespace.name.slice(5);
  }
  const match = /^mcp__(.+?)__/.exec(tool.name);
  return match?.[1];
}

function toolDefinitionChars(tool: ContextToolInput): number {
  try {
    return JSON.stringify({
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.parameters ?? {},
    }).length;
  } catch {
    return tool.name.length + (tool.description?.length ?? 0);
  }
}

/** Guards pi's estimateTokens against partial streaming blocks or test fakes missing fields like `summary`. */
function safeEstimateMessageTokens(msg: unknown): number {
  if (!msg || typeof msg !== "object" || !("role" in msg)) return 0;
  const m = msg as Record<string, unknown>;
  if (m.role === "system") return 0;
  if (m.role === "bashExecution" && m.excludeFromContext) return 0;
  try {
    const t = estimateTokens(msg as Parameters<typeof estimateTokens>[0]);
    if (typeof t === "number" && Number.isFinite(t)) return t;
  } catch {
    // Fall back below when a streaming block or test fake omits a field pi expects.
  }
  if ((m.role === "compactionSummary" || m.role === "branchSummary") && typeof m.content === "string") {
    return tokensFromChars(m.content.length);
  }
  try {
    return tokensFromChars((JSON.stringify(m) ?? "").length);
  } catch {
    return 0;
  }
}

/** Estimates token breakdown across system prompt sections, declared tools, and conversation messages. */
export function computeContextBreakdown(snapshot: ContextSnapshot, compactAt: number): ContextBreakdown {
  let baseChars = 0;
  let soulChars = 0;
  let memoryChars = 0;
  let planChars = 0;
  let otherChars = 0;
  for (const [name, text] of Object.entries(snapshot.systemSections)) {
    if (!text) continue;
    if (name === "soul") soulChars += text.length;
    else if (name === "memory") memoryChars += text.length;
    else if (name === "plan") planChars += text.length;
    else if (PI_SYSTEM_SECTIONS.has(name)) baseChars += text.length;
    else otherChars += text.length;
  }
  const base = tokensFromChars(baseChars);
  const soul = tokensFromChars(soulChars);
  const memory = tokensFromChars(memoryChars);
  const plan = tokensFromChars(planChars);
  const other = tokensFromChars(otherChars);
  const systemPrompt = { total: base + soul + memory + plan + other, base, soul, memory, plan, other };

  let builtInChars = 0;
  const mcpChars = new Map<string, number>();
  for (const tool of snapshot.activeTools) {
    const chars = toolDefinitionChars(tool);
    const server = mcpServerName(tool);
    if (server) mcpChars.set(server, (mcpChars.get(server) ?? 0) + chars);
    else builtInChars += chars;
  }
  const builtIn = tokensFromChars(builtInChars);
  const mcp = [...mcpChars.entries()]
    .map(([server, chars]) => ({ server, tokens: tokensFromChars(chars) }))
    .sort((a, b) => b.tokens - a.tokens || a.server.localeCompare(b.server));
  const tools = {
    total: builtIn + mcp.reduce((sum, entry) => sum + entry.tokens, 0),
    builtIn,
    mcp,
    deferred: snapshot.deferredTools,
  };

  let you = 0;
  let rho = 0;
  let toolResults = 0;
  let summary = 0;
  for (const msg of snapshot.messages) {
    if (!msg || typeof msg !== "object" || !("role" in msg)) continue;
    const role = (msg as { role: unknown }).role;
    if (role === "system") continue;
    const t = safeEstimateMessageTokens(msg);
    if (role === "user" || role === "bashExecution" || role === "custom") you += t;
    else if (role === "assistant") rho += t;
    else if (role === "toolResult") toolResults += t;
    else if (role === "compactionSummary" || role === "branchSummary") summary += t;
  }
  const messages = { total: you + rho + toolResults + summary, you, rho, toolResults, summary };

  return {
    tokens: snapshot.tokens,
    contextWindow: snapshot.contextWindow,
    compactAt,
    systemPrompt,
    tools,
    messages,
    estimatedTotal: systemPrompt.total + tools.total + messages.total,
  };
}

/** Formats the `/context` plain text block with `~` on estimated counts. */
export function formatContextReport(b: ContextBreakdown): string {
  const totalKnown = b.tokens !== null;
  const used = totalKnown ? b.tokens! : b.estimatedTotal;
  const usedStr = totalKnown ? compactCount(used) : `~${compactCount(used)}`;
  const hasWindow = b.contextWindow !== null && b.contextWindow > 0;

  let header = hasWindow
    ? `Context: ${usedStr} / ${compactCount(b.contextWindow!)} (${Math.round((used / b.contextWindow!) * 100)}%)`
    : `Context: ${usedStr} / ?`;
  if (!totalKnown) header += " · updates after the next reply";
  if (b.compactAt > 0) {
    const pct = Math.round(b.compactAt * 100);
    header += hasWindow
      ? ` · compacts at ${pct}% (${compactCount(Math.round(b.compactAt * b.contextWindow!))})`
      : ` · compacts at ${pct}%`;
  }

  const sysParts = [`base ${compactCount(b.systemPrompt.base)}`];
  if (b.systemPrompt.soul > 0) sysParts.push(`soul ${compactCount(b.systemPrompt.soul)}`);
  if (b.systemPrompt.memory > 0) sysParts.push(`memory ${compactCount(b.systemPrompt.memory)}`);
  if (b.systemPrompt.plan > 0) sysParts.push(`plan ${compactCount(b.systemPrompt.plan)}`);
  if (b.systemPrompt.other > 0) sysParts.push(`other ${compactCount(b.systemPrompt.other)}`);

  const toolParts: string[] = [];
  if (b.tools.builtIn > 0 || b.tools.mcp.length === 0) {
    toolParts.push(`built-in ${compactCount(b.tools.builtIn)}`);
  }
  if (b.tools.mcp.length > 0) {
    toolParts.push(`mcp: ${b.tools.mcp.map((m) => `${m.server} ${compactCount(m.tokens)}`).join(", ")}`);
  }
  if (b.tools.deferred > 0) {
    toolParts.push(`deferred: ${b.tools.deferred} ${b.tools.deferred === 1 ? "tool" : "tools"}`);
  }

  const msgParts: string[] = [];
  if (b.messages.you > 0) msgParts.push(`you ${compactCount(b.messages.you)}`);
  if (b.messages.rho > 0) msgParts.push(`rho ${compactCount(b.messages.rho)}`);
  if (b.messages.toolResults > 0) msgParts.push(`tool results ${compactCount(b.messages.toolResults)}`);
  if (b.messages.summary > 0) msgParts.push(`summary ${compactCount(b.messages.summary)}`);

  const sysVal = `~${compactCount(b.systemPrompt.total)}`;
  const toolsVal = `~${compactCount(b.tools.total)}`;
  const msgsVal = `~${compactCount(b.messages.total)}`;
  const freeVal = hasWindow
    ? (totalKnown ? compactCount(Math.max(0, b.contextWindow! - used)) : `~${compactCount(Math.max(0, b.contextWindow! - used))}`)
    : "unknown";
  const valWidth = Math.max(sysVal.length, toolsVal.length, msgsVal.length);
  const row = (label: string, val: string, detail?: string) =>
    detail ? ` ${label.padEnd(15)}${val.padEnd(valWidth + 2)}${detail}` : ` ${label.padEnd(15)}${val}`;

  return [
    header,
    row("System prompt", sysVal, `(${sysParts.join(" · ")})`),
    row("Tools", toolsVal, `(${toolParts.join(" · ")})`),
    row("Messages", msgsVal, msgParts.length > 0 ? `(${msgParts.join(" · ")})` : undefined),
    row("Free", freeVal),
  ].join("\n");
}
