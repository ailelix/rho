import type { Command } from "./commands.ts";

const USAGE = "Usage: /session list | info <id> | load <id> | offload | redirect <id> | delete <id>";

export function sessionCommands(): Command[] {
  return [
    {
      name: "session", aliases: [], usage: "list | info <id> | load <id> | offload | redirect <id> | delete <id>",
      description: "List, inspect, load, offload, redirect or delete sessions",
      subcommands: [
        { name: "list", description: "List sessions" },
        { name: "info", description: "Show a session", arg: "<id>" },
        { name: "load", description: "Load a session here", arg: "<id>" },
        { name: "offload", description: "Detach this place's session" },
        { name: "redirect", description: "Send a detached session's output here", arg: "<id>" },
        { name: "delete", description: "Delete a session", arg: "<id> [confirm]" },
      ],
      async run(c) {
        const [sub = "", id, ...rest] = c.args.split(/\s+/).filter(Boolean);
        switch (sub.toLowerCase()) {
          case "list": return c.router.listSessions(c.place);
          case "offload": return c.router.offload(c.place, c.out);
          case "info": return id ? c.router.sessionInfo(c.place, id) : USAGE;
          case "load": return id ? c.router.load(c.place, c.out, id) : USAGE;
          case "redirect": return id ? c.router.redirect(c.place, id) : USAGE;
          case "delete": return id ? c.router.deleteSession(c.place, id, rest[0]?.toLowerCase() === "confirm") : USAGE;
          default: return USAGE;
        }
      },
      complete(args, router) {
        const m = /^(\S+)\s+(\S*)$/.exec(args.trimStart());
        if (!m || !["load", "info", "redirect", "delete"].includes(m[1]!.toLowerCase())) return [];
        return router.sessionChoices(m[2]!).map((s) => ({ value: `${m[1]} ${s.value}`, label: s.label }));
      },
    },
    {
      name: "new", icon: "🆕", aliases: [], usage: "", description: "Same as /session offload",
      run: (c) => c.router.offload(c.place, c.out),
    },
    {
      name: "bg", aliases: [], usage: "<text>", description: "Run this in a background session",
      async run(c) { return c.args ? c.router.background(c.place, c.args) : "Usage: /bg <text>"; },
    },
    {
      name: "refresh", icon: "🔄", aliases: [], usage: "", description: "Reload skills and reconnect MCP servers here",
      run: (c) => c.router.refresh(c.place),
    },
    {
      name: "status", icon: "📊", aliases: [], usage: "", description: "Show this place and overall rho status",
      run: (c) => c.router.statusReport(c.place),
    },
    {
      name: "context", aliases: [], usage: "", description: "Show context window usage breakdown",
      run: (c) => c.router.contextReport(c.place),
    },
    {
      name: "btw", aliases: [], usage: "<question>", description: "Ask a side question without touching session history",
      started: () => "💬 thinking…",
      async run(c) { return c.args ? c.router.btw(c.place, c.out, c.args, c.signal) : "Usage: /btw <question>"; },
    },
    {
      name: "goal", aliases: [], usage: "[rounds=N] [hours=N] <text> | clear | resume", description: "Keep working toward a pinned goal across runs",
      run: (c) => c.router.goal(c.place, c.out, c.args),
    },
    {
      name: "learn", aliases: [], usage: "[focus]", description: "Turn what worked here into a skill",
      run: (c) => c.router.learn(c.place, c.out, c.args),
    },
    {
      name: "resume", aliases: [], usage: "[id]", description: "Resume a session, or list sessions",
      async run(c) {
        const arg = c.args.trim();
        if (!arg) return c.router.listSessions(c.place);
        if (/\s/.test(arg)) return "Usage: /resume [id]";
        return c.router.load(c.place, c.out, arg);
      },
      complete: (args, router) => (/\s/.test(args.trimStart()) ? [] : router.sessionChoices(args.trim())),
    },
  ];
}
