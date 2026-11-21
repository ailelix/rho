import type { Outgoing, Place } from "./platform.ts";

export interface CommandContext { place: Place; out: Outgoing; args: string; router: RouterApi }

/** Implemented by Router (Task 9). */
export interface RouterApi {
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
  sessionInfo(place: Place, id: string): Promise<string>;
  /** For autocomplete: "<short>  <title>" per recent session, newest first. */
  sessionChoices(prefix: string): { value: string; label: string }[];
}

export interface Command {
  name: string;
  aliases: string[];
  usage: string;
  description: string;
  run(c: CommandContext): Promise<string | void>;
  /** Autocomplete: `value` is the full argument text the command would receive. */
  complete?(args: string, router: RouterApi): { value: string; label: string }[];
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

function textCommand(name: string, aliases: string[], description: string, call: (c: CommandContext, text: string) => Promise<void>): Command {
  return {
    name, aliases, usage: "<text>", description,
    async run(c) {
      if (!c.args) return `Usage: /${name} <text>`;
      await call(c, c.args);
    },
  };
}

export function v1Commands(): Command[] {
  const commands: Command[] = [
    {
      name: "stop", aliases: [], usage: "[id]", description: "Stop the current run",
      run: (c) => c.router.stop(c.place, c.args || undefined),
      complete: (args, router) => router.sessionChoices(args.trim()),
    },
    textCommand("steer", [], "Redirect the current run", (c, t) => c.router.steer(c.place, c.out, t)),
    textCommand("queue", ["q"], "Run this after the current run finishes", (c, t) => c.router.queue(c.place, c.out, t)),
    {
      name: "compact", aliases: [], usage: "", description: "Compact the session context",
      async run(c) { return (await c.router.compact(c.place)) === "compacted" ? "Compacted." : "Nothing to compact yet."; },
    },
    {
      name: "model", aliases: [], usage: "[model]", description: "Show or switch the model",
      run: (c) => c.router.model(c.place, c.args),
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

/** Lists the registry's commands at call time, so commands registered after it still show. */
export function helpCommand(registry: CommandRegistry): Command {
  return {
    name: "help", aliases: [], usage: "", description: "List commands",
    async run() {
      return registry.list().map((c) => {
        const head = c.aliases.length ? `/${c.name} (${c.aliases.map((a) => `/${a}`).join(", ")})` : `/${c.name}`;
        return `${head}${c.usage ? ` ${c.usage}` : ""} — ${c.description}`;
      }).join("\n");
    },
  };
}

const YES = new Set(["yes", "y", "ok", "okay", "approve", "allow", "好", "好的", "是", "是的", "可以", "行", "同意", "允许"]);
const NO = new Set(["no", "n", "nope", "deny", "不", "不要", "不行", "否", "拒绝", "别"]);

/** A plain yes or no reply to a pending approval: trimmed, lowercased, trailing `.!。！` dropped. */
export function plainApprovalAnswer(text: string): "once" | "deny" | null {
  const t = text.trim().toLowerCase().replace(/[.!。！]+$/, "");
  return YES.has(t) ? "once" : NO.has(t) ? "deny" : null;
}
