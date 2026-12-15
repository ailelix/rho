import { matchModels, type CatalogProvider } from "../models/catalog.ts";
import type { Outgoing, Place } from "./platform.ts";
import { peerCommandVisible } from "./peer-commands.ts";

export interface CommandContext { place: Place; out: Outgoing; args: string; router: RouterApi; signal?: AbortSignal }

/** Implemented by Router (Task 9). */
export interface RouterApi {
  /** Sends text like an owner message while keeping a distinct owner task for approval, recall and titles. */
  messageAs(place: Place, out: Outgoing, text: string, ownerText: string): Promise<void>;
  /** Detaches the place's session (it keeps running and reports here) so the place starts fresh; returns the reply text. */
  offload(place: Place, out: Outgoing): Promise<string>;
  /** Starts a detached session running `text`, reporting to this place. */
  background(place: Place, text: string): Promise<string>;
  /** Stops the attached session's run, or the session `id`'s; returns the reply text. */
  stop(place: Place, id?: string): Promise<string>;
  steer(place: Place, out: Outgoing, text: string): Promise<void>;
  queue(place: Place, out: Outgoing, text: string): Promise<void>;
  compact(place: Place): Promise<"compacted" | "nothing">;
  model(place: Place, arg: string): Promise<string>;
  approve(place: Place, scope: "once" | "session" | "always", id?: string): Promise<string | void>;
  deny(place: Place, id?: string): Promise<string | void>;
  /** Attaches session `id` to this place (detaching the place's own); returns the reply text. */
  load(place: Place, out: Outgoing, id: string): Promise<string>;
  /** Makes this place the report place of a running detached session. */
  redirect(place: Place, id: string): Promise<string>;
  /** Asks first; with `confirm`, deletes an idle session. */
  deleteSession(place: Place, id: string, confirm: boolean): Promise<string>;
  /** The formatted /session list text. */
  listSessions(place: Place): Promise<string>;
  /** One session's facts, as /session info shows them. */
  sessionInfo(place: Place, id: string): Promise<string>;
  /** Reloads skills and reconnects MCP servers in the place's attached session; waits for the run to end. */
  refresh(place: Place): Promise<string>;
  /** Status summary for this place and rho as a whole, as `/status` shows it. */
  statusReport(place: Place): Promise<string>;
  /** Context window usage and breakdown for this place's attached session, as `/context` shows it. */
  contextReport(place: Place): Promise<string>;
  /** Answers a side question from a snapshot of the place's active session without touching history. */
  btw(place: Place, out: Outgoing, question: string, signal?: AbortSignal): Promise<string>;
  /** Sets, inspects, clears, or resumes this place's pinned `/goal`. */
  goal(place: Place, out: Outgoing, args: string): Promise<string>;
  /** Queues an internal prompt to turn the place's conversation into a skill, then reloads skills. */
  learn(place: Place, out: Outgoing, focus: string): Promise<string>;
  /** For autocomplete: "<short>  <title>" per recent session, newest first. */
  sessionChoices(prefix: string): { value: string; label: string }[];
  /** Reverts one undo record: `/undo`, `/undo list`, `/undo <id>`, `/undo <id> force`. */
  undo(place: Place, args: string): Promise<string>;
  /** Autocomplete for `/undo`: recorded ids, newest first. */
  undoChoices(prefix: string): { value: string; label: string }[];
  /** Whether this place carries an external peer (A2A), for command filtering. */
  isPeerPlace?(place: Place): boolean;
}

export interface Command {
  name: string;
  aliases: string[];
  usage: string;
  description: string;
  run(c: CommandContext): Promise<string | void>;
  /** Leads the command's reply, so replies are easy to tell apart in a channel; skipped when the reply starts with an emoji. */
  icon?: string;
  /**
   * For a command that takes a while: text shown at once while it runs (Discord's deferred reply). The result
   * still follows; it goes below when other output was posted meanwhile.
   */
  started?(args: string): string;
  /** Autocomplete: `value` is the full argument text the command would receive. */
  complete?(args: string, router: RouterApi): { value: string; label: string }[];
  /**
   * The first argument words the command takes, for platforms with native subcommands (Discord): each becomes a
   * subcommand, and the rest of the arguments is one plain text field, required unless its `arg` is in brackets.
   */
  subcommands?: Subcommand[];
}

export interface Subcommand {
  name: string;
  description: string;
  /** What follows the subcommand, like `<id>` or `[id]`; absent when it takes nothing. */
  arg?: string;
}

export class CommandRegistry {
  private readonly commands: Command[] = [];
  private readonly byKey = new Map<string, Command>();

  register(c: Command): void {
    const keys = [c.name, ...c.aliases].map((k) => k.toLowerCase());
    for (const k of keys) {
      if (this.byKey.has(k)) throw new Error(`Duplicate command name or alias: /${k}`);
    }
    for (const k of keys) this.byKey.set(k, c);
    this.commands.push(c);
  }

  list(): Command[] {
    return [...this.commands];
  }

  /**
   * The command a line names, and its arguments, trimmed. `keepTrailing` keeps the arguments' trailing
   * whitespace, for completion: in `/session load ` the space says the next word starts here.
   */
  match(text: string, o: { keepTrailing?: boolean } = {}): { command: Command; args: string } | null {
    const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(o.keepTrailing ? text.trimStart() : text.trim());
    if (!m) return null;
    const command = this.byKey.get(m[1]!.toLowerCase());
    const args = m[2] ?? "";
    return command ? { command, args: o.keepTrailing ? args : args.trim() } : null;
  }
}

const STARTS_WITH_EMOJI = /^\p{Extended_Pictographic}/u;

/** A command's reply with its icon in front, unless the reply already starts with an emoji. */
export function withIcon(icon: string | undefined, text: string): string {
  return icon && !STARTS_WITH_EMOJI.test(text) ? `${icon} ${text}` : text;
}

function textCommand(name: string, aliases: string[], description: string, call: (c: CommandContext, text: string) => Promise<void>): Command {
  return {
    name, aliases, usage: "<text>", description,
    async run(c) {
      if (!c.args) return `Usage: /${name} <text>`;
      await call(c, c.args);
    },
  };
}

/** What `/model` completes from: the catalog's lists, read without waiting. */
export interface ModelLists {
  list(): CatalogProvider[];
  refreshIfStale(): void;
}

export function coreCommands(o: { models?: ModelLists } = {}): Command[] {
  const commands: Command[] = [
    {
      name: "stop", icon: "⏹️", aliases: [], usage: "[id]", description: "Stop the current run",
      run: (c) => c.router.stop(c.place, c.args || undefined),
      complete: (args, router) => router.sessionChoices(args.trim()),
    },
    textCommand("steer", [], "Redirect the current run", (c, t) => c.router.steer(c.place, c.out, t)),
    textCommand("queue", ["q"], "Run this after the current run finishes", (c, t) => c.router.queue(c.place, c.out, t)),
    {
      name: "compact", icon: "🗜️", aliases: [], usage: "", description: "Compact the session context",
      async run(c) { return (await c.router.compact(c.place)) === "compacted" ? "Compacted." : "Nothing to compact yet."; },
    },
    {
      name: "model", icon: "🤖", aliases: [], usage: "[model | reset]", description: "Show or switch the model",
      run: (c) => c.router.model(c.place, c.args),
      ...(o.models ? {
        complete: (args: string) => {
          o.models!.refreshIfStale();
          return matchModels(o.models!.list(), args);
        },
      } : {}),
    },
  ];
  return commands;
}

const APPROVAL_USAGE = "Usage: /approval [once|session|always] [<id>]";
const SCOPES = ["once", "session", "always"] as const;
const ID = /^[0-9a-f]{4,32}$/i;

export function approvalCommands(): Command[] {
  return [
    {
      name: "approval", aliases: [], usage: "[once|session|always] [<id>]", description: "Approve the pending call",
      async run(c) {
        const parts = c.args.split(/\s+/).filter(Boolean);
        const scope = SCOPES.find((s) => s === parts[0]?.toLowerCase());
        if (scope) parts.shift();
        const [id, ...extra] = parts;
        if (extra.length || (id !== undefined && !ID.test(id))) return APPROVAL_USAGE;
        return c.router.approve(c.place, scope ?? "once", id?.toLowerCase());
      },
      complete(args, router) {
        const m = /^(?:(once|session|always)\s+)?(\S*)$/i.exec(args.trimStart());
        if (!m) return [];
        const head = m[1] ? `${m[1]} ` : "";
        const scopes = m[1] ? [] : SCOPES.filter((s) => s.startsWith(m[2]!.toLowerCase())).map((s) => ({ value: s, label: s }));
        return [...scopes, ...router.sessionChoices(m[2]!).map((s) => ({ value: head + s.value, label: s.label }))];
      },
    },
    {
      name: "deny", aliases: [], usage: "[id]", description: "Deny the pending call",
      run: (c) => c.router.deny(c.place, c.args.trim() || undefined),
      complete: (args, router) => router.sessionChoices(args.trim()),
    },
  ];
}

export function undoCommands(): Command[] {
  return [
    {
      name: "undo", aliases: [], usage: "[list | <id> [force]]", description: "Revert this session's latest file write",
      run: (c) => c.router.undo(c.place, c.args),
      complete: (args, router) => router.undoChoices(args.trim()),
    },
  ];
}

/** Lists the registry's commands at call time, so commands registered after it still show. */
export function helpCommand(registry: CommandRegistry): Command {
  return {
    name: "help", icon: "❓", aliases: [], usage: "", description: "List commands",
    async run(c) {
      const peer = c.router.isPeerPlace?.(c.place) ?? false;
      return registry.list().filter((cc) => !peer || peerCommandVisible(cc.name)).map((c) => {
        const head = c.aliases.length ? `/${c.name} (${c.aliases.map((a) => `/${a}`).join(", ")})` : `/${c.name}`;
        return `${head}${c.usage ? ` ${c.usage}` : ""} — ${c.description}`;
      }).join("\n");
    },
  };
}

/**
 * A command that hands the owner's text to the session as a run, rather than answering by itself: `/steer`,
 * `/queue`, and `/skill <name> …` (not `/skill`, `/skill list` or `/skill remove`). Platforms echo such a command
 * as the owner's message, render its answer as model output, and leave the run's progress open.
 */
export function isRunCommand(m: { command: { name: string }; args: string } | null | undefined): boolean {
  if (!m) return false;
  if (m.command.name === "steer" || m.command.name === "queue") return true;
  if (m.command.name !== "skill") return false;
  const first = m.args.trim().split(/\s+/)[0] ?? "";
  return first !== "" && first !== "list" && first !== "remove";
}
