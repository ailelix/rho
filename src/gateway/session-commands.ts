import type { Command } from "./commands.ts";

const USAGE = "Usage: /session list | info <id> | load <id> | offload | redirect <id> | delete <id>";

export function sessionCommands(): Command[] {
  return [
    {
      name: "session", aliases: [], usage: "list | info <id> | load <id> | offload | redirect <id> | delete <id>",
      description: "List, inspect, load, offload, redirect or delete sessions",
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
      name: "new", aliases: [], usage: "", description: "Same as /session offload",
      run: (c) => c.router.offload(c.place, c.out),
    },
    {
      name: "bg", aliases: [], usage: "<text>", description: "Run this in a background session",
      async run(c) { return c.args ? c.router.background(c.place, c.args) : "Usage: /bg <text>"; },
    },
    {
      name: "refresh", aliases: [], usage: "", description: "Reload skills and reconnect MCP servers here",
      run: (c) => c.router.refresh(c.place),
    },
    {
      name: "status", aliases: [], usage: "", description: "Show this place and overall rho status",
      run: (c) => c.router.statusReport(c.place),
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
