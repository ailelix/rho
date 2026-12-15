import { computeContextBreakdown, formatContextReport } from "../engine/context.ts";
import { formatMcpReport, type McpStatusSnapshot } from "../mcp/transport.ts";
import type { PlanStep, SessionRecord } from "../store/db.ts";
import { capGoalText } from "../utils/todo-view.ts";
import { compactCount } from "../utils/visible.ts";
import { readSessionHistory, type HistoryEntry } from "./history.ts";
import { shortIds } from "./ids.ts";
import { placeId, type Place, type StatusView } from "./platform.ts";
import type { PlanInLine } from "./progress.ts";
import {
  btwApprovalKey,
  isRunning,
  placeApprovalKey,
  refString,
  UNTITLED,
  type RouterCore,
  type SessionState,
} from "./router-core.ts";

export interface ViewSubagentQueries {
  runningSubagents(s: SessionState): SessionState[];
  commandSubagents(placeKey: string): SessionState[];
}

export class RouterViews {
  constructor(private readonly core: RouterCore, private readonly subs: ViewSubagentQueries) {}

  /** Live MCP server statuses for the place's currently open session, if any. */
  mcpStatusFor(place: Place): McpStatusSnapshot | undefined {
    return this.core.attachedState(place)?.agent?.mcpStatus;
  }

  stateText(s: SessionState | undefined): string {
    return isRunning(s) ? `running ${s!.turns}/${this.core.o.runs.maxTurns}` : "idle";
  }

  whereText(r: SessionRecord, key: string): string {
    if (r.attachedPlace) return `${r.attachedTitle ?? r.reportTitle}${r.attachedPlace === key ? " (here)" : ""}`;
    return `detached → ${r.reportTitle}`;
  }

  /** A session's model: its override, else its open agent's, else the default role's primary. */
  modelOf(rec: SessionRecord | undefined, s: SessionState | undefined): string {
    return rec?.modelOverride ?? s?.agent?.modelRef ?? refString(this.core.o.defaultRole.primary);
  }

  /** The plan's in-progress step for the progress line, when there is one. */
  planInLine(s: SessionState): PlanInLine | undefined {
    const steps = this.core.o.plans?.get(s.id);
    if (!steps?.length) return undefined;
    const at = steps.findIndex((st) => st.status === "in_progress");
    return at >= 0 ? { at: at + 1, of: steps.length, step: steps[at]!.text } : undefined;
  }

  /** What a place's status line shows: its attached session, the model, and the context used of the window. */
  status(placeKey: string): StatusView {
    const { store, contextWindow, plans, goals } = this.core.o;
    const rec = store.attached(placeKey);
    const s = rec && this.core.sessions.get(rec.id);
    const model = this.modelOf(rec, s || undefined);
    const window = s?.agent?.contextWindow() ?? contextWindow?.(model) ?? null;
    // Whole numbers: the TUI's v3 parser refuses a fractional count and would drop the connection.
    const whole = (n: number | null) => (n === null ? null : Math.round(n));
    const commandSubs = this.subs.commandSubagents(placeKey).length;
    const sessionRunning = rec ? isRunning(s || undefined) : false;
    const runningSubs = rec && s ? this.subs.runningSubagents(s).length : 0;
    // A command's subagent (an /install) or a running background subagent is activity at the place even when the parent is idle.
    const running = sessionRunning || runningSubs > 0 || commandSubs > 0;
    const subagents = runningSubs + commandSubs;
    const acpSubagents = [...(rec && s ? this.subs.runningSubagents(s) : []), ...this.subs.commandSubagents(placeKey)].filter((sub) => sub.acp).length;
    const g = rec ? goals?.get(rec.id) : undefined;
    return {
      ...(rec ? { session: { short: s?.short ?? shortIds(store.ids()).get(rec.id) ?? rec.id, title: rec.title ?? UNTITLED } } : {}),
      model,
      contextTokens: whole(s?.agent?.contextTokens() ?? null),
      contextWindow: whole(window),
      ...(rec && plans?.get(rec.id)?.length ? { plan: plans.get(rec.id)! } : {}),
      ...(g ? { goal: { round: g.round, maxRounds: g.maxRounds, status: g.status, text: capGoalText(g.text) } } : {}),
      ...(running ? { running: true } : {}),
      ...(subagents > 0 ? { subagents } : {}),
      ...(acpSubagents > 0 ? { acpSubagents } : {}),
    };
  }

  /** `/status`: summary of this place and rho as a whole (omitting approval mode per v3 design). */
  async statusReport(place: Place): Promise<string> {
    const key = placeId(place);
    const { store, runs, approvals, plans, goals, contextWindow, configuredMcpNames } = this.core.o;
    const rec = store.attached(key);
    const s = rec ? this.core.sessions.get(rec.id) : undefined;
    const now = this.core.now();
    const short = rec ? (s?.short ?? shortIds(store.ids()).get(rec.id) ?? rec.id) : undefined;
    const sessionLine = rec ? `${rec.title ?? UNTITLED} (${short})` : "none";

    const maxTurns = runs.maxTurns === 0 ? "∞" : String(runs.maxTurns);
    let runLine = "idle";
    if (isRunning(s)) {
      const elapsed = s!.runStartedAt !== undefined ? formatElapsed(now - s!.runStartedAt) : "0s";
      const queued = s!.pending > 1 ? `, ${s!.pending - 1} queued` : "";
      runLine = `running (turn ${s!.turns}/${maxTurns}, ${elapsed}${queued})`;
    }

    const subs = [...(s ? this.subs.runningSubagents(s) : []), ...this.subs.commandSubagents(key)];
    const acpCount = subs.filter((sub) => sub.acp).length;
    const subLine = subs.length
      ? `${subs.length} running${acpCount ? ` (${acpCount} ACP)` : ""} (${subs.map((sub) => `${subTag(sub)}: turn ${sub.turns}, ${sub.runStartedAt !== undefined ? formatElapsed(now - sub.runStartedAt) : "0s"}`).join("; ")})`
      : "none";

    const steps = rec ? plans?.get(rec.id) : undefined;
    let planLine = "none";
    if (steps?.length) {
      const at = steps.findIndex((st) => st.status === "in_progress");
      if (at >= 0) planLine = `${at + 1}/${steps.length} ${steps[at]!.text}`;
      else planLine = `${steps.filter((st) => st.status === "done").length}/${steps.length} done`;
    }

    const model = this.modelOf(rec, s);
    const tokens = s?.agent?.contextTokens() ?? null;
    const window = s?.agent?.contextWindow() ?? contextWindow?.(model) ?? null;
    const contextText = tokens === null && window === null
      ? "unknown"
      : `${tokens === null ? "?" : compactCount(tokens)} / ${window === null ? "?" : compactCount(window)}`;

    const pendingParts: string[] = [];
    if (approvals) {
      if (rec && approvals.pending(rec.id)) pendingParts.push(approvals.pendingTool?.(rec.id) ?? "waiting");
      for (const sub of subs) {
        if (approvals.pending(sub.id)) pendingParts.push(`${approvals.pendingTool?.(sub.id) ?? "waiting"} (${sub.short})`);
      }
      const pk = placeApprovalKey(place);
      if (approvals.pending(pk)) pendingParts.push(approvals.pendingTool?.(pk) ?? "waiting");
      const bk = btwApprovalKey(place);
      if (approvals.pending(bk)) pendingParts.push(`${approvals.pendingTool?.(bk) ?? "waiting"} (btw)`);
    }
    const pendingLine = pendingParts.length ? pendingParts.join(", ") : "none";

    let detachedRunning = 0;
    for (const st of this.core.sessions.values()) {
      if (st.persist && isRunning(st) && store.get(st.id)?.attachedPlace === null) detachedRunning++;
    }

    const snap = this.mcpStatusFor(place);
    const mcpReport = snap ? formatMcpReport(snap) : undefined;
    let mcpLines: string[];
    if (mcpReport) {
      mcpLines = mcpReport.split("\n");
    } else if (snap) {
      mcpLines = ["MCP servers: none configured"];
    } else {
      const configured = configuredMcpNames?.() ?? [];
      mcpLines = configured.length
        ? ["MCP servers:", ...configured.map((n) => `  ${n}: not connected yet (no session open)`)]
        : ["MCP servers: no session open yet"];
    }

    const g = rec ? goals?.get(rec.id) : undefined;
    const maxR = g && g.maxRounds > 0 ? String(g.maxRounds) : "∞";
    const goalLine = g ? `🎯 ${g.round}/${maxR} (${g.status}) — ${g.text}` : undefined;

    return [
      "This place:",
      `  Session: ${sessionLine}`,
      `  Run: ${runLine}`,
      `  Subagents: ${subLine}`,
      `  Plan: ${planLine}`,
      ...(goalLine ? [`  Goal: ${goalLine}`] : []),
      `  Model: ${model} (context: ${contextText})`,
      `  Pending approval: ${pendingLine}`,
      "",
      "rho:",
      `  Detached: ${detachedRunning} running`,
      ...mcpLines.map((l) => `  ${l}`),
    ].join("\n");
  }

  /** `/context`: context window usage and estimated breakdown for the place's attached session. */
  async contextReport(place: Place): Promise<string> {
    const key = placeId(place);
    const { store, sessions, contextWindow, defaultRole } = this.core.o;
    const rec = store.attached(key);
    if (!rec) return "No active session.";
    // After an idle close or a restart the session is attached but its agent is gone: open it for the report.
    const s = this.core.stateOf(rec.id, rec.platform);
    const { agent } = await this.core.ensureAgent(s, defaultRole);
    const model = this.modelOf(rec, s);
    const snap = agent.contextSnapshot(contextWindow?.(model) ?? null);
    return formatContextReport(computeContextBreakdown(snap, sessions.compactAt));
  }

  async sessionInfo(place: Place, id: string): Promise<string> {
    const r = this.core.byId(id);
    if ("error" in r) return r.error;
    const rec = this.core.o.store.get(r.id)!;
    const s = this.core.sessions.get(rec.id);
    const tokens = s?.agent?.contextTokens() ?? null;
    const model = this.modelOf(rec, s);
    const ap = this.core.o.approvals;
    const pending = ap?.pending(rec.id) ? (ap.pendingTool?.(rec.id) ?? "yes") : "none";
    const plan = this.core.o.plans?.get(rec.id);
    return [
      `Title: ${rec.title ?? UNTITLED}`,
      `Id: ${rec.id}`,
      `Where: ${this.whereText(rec, placeId(place))}`,
      `Model: ${model}`,
      `Context tokens: ${tokens ?? "unknown"}`,
      `State: ${this.stateText(s)}`,
      ...(s && s.subagents.size > 0
        ? [`Subagents: ${[...s.subagents].map((sub) => `${subTag(sub)} (${isRunning(sub) ? "running" : "idle"})`).join(", ")}`]
        : []),
      `Pending approval: ${pending}`,
      ...(plan?.length ? ["", "Plan:", ...planLines(plan)] : []),
    ].join("\n");
  }

  /** Persisted transcript entries for the session attached to `placeKey`, if any. */
  async history(placeKey: string): Promise<HistoryEntry[] | undefined> {
    const rec = this.core.o.store.attached(placeKey);
    return rec ? ((await this.sessionHistory(rec.id)) ?? []) : undefined;
  }

  async sessionHistory(sessionId: string): Promise<HistoryEntry[] | undefined> {
    const file = this.core.sessions.get(sessionId)?.agent?.sessionFile ?? this.core.o.store.get(sessionId)?.file;
    if (!file) return undefined;
    return readSessionHistory(file, this.core.o.runs.progress === "detailed", this.core.o.media, this.core.o.skillsDir);
  }
}

/** `short [ACP:name]` for an ACP-backed subagent, `short` otherwise. */
function subTag(sub: SessionState): string {
  return sub.acp ? `${sub.short} [ACP:${sub.acp}]` : sub.short;
}

/** The plan as /session info shows it: one line per step, in checkbox form. */
function planLines(steps: PlanStep[]): string[] {
  return steps.map((st) => `- [${st.status === "in_progress" ? "~" : st.status === "done" ? "x" : " "}] ${st.text}`);
}

export function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  if (min < 60) return rem > 0 ? `${min}m ${rem}s` : `${min}m`;
  const hr = Math.floor(min / 60);
  const mrem = min % 60;
  return mrem > 0 ? `${hr}h ${mrem}m` : `${hr}h`;
}
