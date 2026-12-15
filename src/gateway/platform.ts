import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ApprovalChoice, ApprovalHandle, ApprovalView } from "../approval/view.ts";
import type { CatalogProvider } from "../models/catalog.ts";
import type { GoalStatus, PlanStep } from "../store/db.ts";
import type { HistoryEntry } from "./history.ts";

export interface Place {
  /** The platform's name, e.g. "discord". */
  platform: string;
  /**
   * The place's key within its platform, without the platform prefix: "dm-123", not "discord:dm-123".
   * The Router adds the prefix (`${platform}:${key}`) for rho.db and its own bookkeeping.
   */
  key: string;
  /** A human-readable name for the place, e.g. "DM" or "#general". */
  title: string;
}

export const placeId = (p: Place) => `${p.platform}:${p.key}`;

/** What a place's status line shows. */
export interface StatusView {
  /** The attached session; absent when the place has none. */
  session?: { short: string; title: string };
  /** The model ref, `provider/id`. */
  model: string;
  /** The attached session's context tokens; null when unknown or when there is no session. */
  contextTokens: number | null;
  /** The model's context window; null when unknown. */
  contextWindow: number | null;
  /** The attached session's plan, when it has one. */
  plan?: PlanStep[];
  /** The attached session's `/goal` progress, when a goal exists. */
  goal?: { round: number; maxRounds: number; status: GoalStatus; text?: string };
  /** True while the attached session has an active or queued run. */
  running?: boolean;
  /** Number of running subagents in the attached session (omitted when 0). */
  subagents?: number;
  /** How many of those are ACP-backed (omitted when none). */
  acpSubagents?: number;
}

export interface Outgoing {
  reply(text: string): Promise<void>;
  /**
   * A note from rho itself rather than the conversation, such as MCP servers' state when a session opens. A
   * platform that does not style it apart leaves it out, and the note is posted as a reply.
   */
  notice?(text: string): Promise<void>;
  typing(): Promise<void>;
  progress(line: string): Promise<void>;
  /** One completed tool-call line emitted when `[runs] progress = "detailed"`. */
  detail?(line: string): Promise<void>;
  finishProgress(ok: boolean): Promise<void>;
  ack(kind: "steered" | "queued"): Promise<void>;
  attach(path: string, caption?: string): Promise<void>;
  /** The place's status line, whenever it may have changed; platforms that do not show one ignore it. */
  status?(view: StatusView): void;
  /** Replaces the place's TUI transcript with an attached session's history when loaded/resumed. */
  history?(entries: HistoryEntry[]): void;
  /** True when the platform displays full session history itself (like the web chat) and needs no text recap on `/session load`. */
  showsHistory?: boolean;
  /**
   * Asks the owner for a secret an MCP server needs (a masked field in the TUI, a modal on Discord).
   * Resolves undefined when it is not entered or the platform cannot ask; the value never enters a model's context.
   */
  secret?(name: string, signal?: AbortSignal): Promise<string | undefined>;
  /** Whether a secret can be asked right now. */
  canAskSecret?(): boolean;
  approval(view: ApprovalView): Promise<ApprovalHandle>;
}

export interface Platform {
  readonly name: string;
  start(gateway: Gateway): Promise<void>;
  stop(): Promise<void>;
  messageTools(place: Place, out: Outgoing): ToolDefinition[];
  /**
   * Posts text into a place by its Router id ("discord:dm-123"), for cron output. Returns the ids of the
   * messages posted, or [] when the place is gone. Absent on a platform that cannot reach a place unprompted.
   */
  post?(place: string, text: string): Promise<string[]>;
  /**
   * The platform's home channel, as a Router place id: where rho posts notices of its own (the shutdown notice)
   * through `post`. Undefined when the owner configured none, it cannot be reached, or the platform has none.
   */
  homePlace?(): Promise<string | undefined>;
  /**
   * An Outgoing for a place by its Router id, so a session's output can reach a place other than the one the
   * message came from. Undefined when the place is not this platform's or cannot be reached.
   */
  outgoing(placeId: string): Outgoing | undefined;
}

/** A command as a client's autocomplete shows it. */
export interface CommandInfo { name: string; description: string; usage: string }

export interface Gateway {
  message(place: Place, out: Outgoing, text: string, images?: ImageContent[], quoted?: string): Promise<void>;
  answerApproval(id: string, choice: ApprovalChoice): Promise<boolean>;
  /** Stops the place's attached session (A2A's tasks/cancel uses this). */
  stop?(place: Place): Promise<string>;
  /** Completions for a partly typed command line; `value` is the full argument text the command would receive. */
  complete(text: string, place?: Place): { value: string; label: string }[];
  /** The registry's commands, for a client's autocomplete; a peer place sees only what it may use. */
  commandList(place?: Place): CommandInfo[];
  /** The providers' model lists for a model picker, refreshed first when stale or forced. */
  models?(o?: { force?: boolean }): Promise<CatalogProvider[]>;
  /** A place's status line, by Router id ("tui:tui"). */
  status(placeKey: string): StatusView;
  /** The attached session's persisted transcript history, for TUI startup or reconnect. */
  history?(placeKey: string): Promise<HistoryEntry[] | undefined> | HistoryEntry[] | undefined;
}
