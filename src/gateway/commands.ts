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

  match(text: string): { command: Command; args: string } | null {
    const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    if (!m) return null;
    const command = this.byKey.get(m[1]!.toLowerCase());
    return command ? { command, args: (m[2] ?? "").trim() } : null;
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
      name: "new", aliases: [], usage: "", description: "Start a fresh session",
      run: (c) => c.router.offload(c.place, c.out),
    },
    {
      name: "stop", aliases: [], usage: "[id]", description: "Stop the current run",
      run: (c) => c.router.stop(c.place, c.args || undefined),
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

export function approvalCommands(): Command[] {
  const scopes = ["once", "session", "always"] as const;
  return [
    {
      name: "approval", aliases: [], usage: "[once|session|always]", description: "Approve the pending call",
      async run(c) {
        const arg = (c.args || "once").toLowerCase();
        const scope = scopes.find((s) => s === arg);
        if (!scope) return "Usage: /approval [once|session|always]";
        return c.router.approve(c.place, scope);
      },
    },
    {
      name: "deny", aliases: [], usage: "", description: "Deny the pending call",
      run: (c) => c.router.deny(c.place),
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
