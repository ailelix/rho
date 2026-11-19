import type { Outgoing, Place } from "./platform.ts";

export interface CommandContext { place: Place; out: Outgoing; args: string; router: RouterApi }

/** Implemented by Router (Task 9). */
export interface RouterApi {
  newSession(place: Place): Promise<void>;
  stop(place: Place): Promise<boolean>;
  steer(place: Place, out: Outgoing, text: string): Promise<void>;
  queue(place: Place, out: Outgoing, text: string): Promise<void>;
  compact(place: Place): Promise<"compacted" | "nothing">;
  model(place: Place, arg: string): Promise<string>;
  approve(place: Place, scope: "once" | "session" | "always"): Promise<string | void>;
  deny(place: Place): Promise<string | void>;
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
      async run(c) { await c.router.newSession(c.place); return "Started a fresh session."; },
    },
    {
      name: "stop", aliases: [], usage: "", description: "Stop the current run",
      async run(c) { return (await c.router.stop(c.place)) ? "Stopped." : "Nothing is running."; },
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
