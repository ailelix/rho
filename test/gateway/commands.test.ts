import { describe, expect, test } from "bun:test";
import { sessionCommands } from "../../src/gateway/session-commands.ts";
import { approvalCommands, CommandRegistry, isRunCommand, withIcon, helpCommand, coreCommands, undoCommands, type CommandContext, type RouterApi } from "../../src/gateway/commands.ts";
import type { Outgoing, Place } from "../../src/gateway/platform.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const out = {} as Outgoing;

function fakeRouter(over: Partial<RouterApi> = {}) {
  const calls: string[] = [];
  const router: RouterApi = {
    offload: async () => { calls.push("new"); return "offloaded"; },
    refresh: async () => { calls.push("refresh"); return "Reloaded skills and MCP servers."; },
    statusReport: async () => { calls.push("status"); return "This place:\n  Session: none"; },
    contextReport: async () => { calls.push("context"); return "Context: 10k / 200k (5%)"; },
    btw: async (_p, _o, q) => { calls.push(`btw:${q}`); return `💬 btw\n\nanswer to ${q}`; },
    goal: async (_p, _o, a) => { calls.push(`goal:${a}`); return `goal:${a}`; },
    learn: async (_p, _o, a) => { calls.push(`learn:${a}`); return `learn:${a}`; },
    background: async (_p, t) => { calls.push(`bg:${t}`); return "bg"; },
    stop: async (_p, id) => { calls.push(id ? `stop:${id}` : "stop"); return "Stopped."; },
    steer: async (_p, _o, t) => { calls.push(`steer:${t}`); },
    queue: async (_p, _o, t) => { calls.push(`queue:${t}`); },
    messageAs: async () => {},
    compact: async () => { calls.push("compact"); return "compacted"; },
    model: async (_p, a) => { calls.push(`model:${a}`); return `model says ${a}`; },
    approve: async (_p, scope, id) => { calls.push(id ? `approve:${scope}:${id}` : `approve:${scope}`); },
    deny: async (_p, id) => { calls.push(id ? `deny:${id}` : "deny"); },
    load: async (_p, _o, id) => { calls.push(`load:${id}`); return "loaded"; },
    redirect: async (_p, id) => { calls.push(`redirect:${id}`); return "redirected"; },
    deleteSession: async (_p, id, confirm) => { calls.push(`delete:${id}:${confirm}`); return "deleted"; },
    listSessions: async () => { calls.push("list"); return "list"; },
    sessionInfo: async (_p, id) => { calls.push(`info:${id}`); return "info"; },
    sessionChoices: () => [],
    undo: async (_p, a) => { calls.push(`undo:${a}`); return `undo:${a}`; },
    undoChoices: () => [],
    ...over,
  };
  return { router, calls };
}

function registry() {
  const r = new CommandRegistry();
  for (const c of coreCommands()) r.register(c);
  for (const c of sessionCommands()) r.register(c);
  for (const c of approvalCommands()) r.register(c);
  for (const c of undoCommands()) r.register(c);
  r.register(helpCommand(r));
  return r;
}

async function run(name: string, args: string, router: RouterApi) {
  const m = registry().match(`/${name}${args ? " " + args : ""}`)!;
  const ctx: CommandContext = { place, out, args: m.args, router };
  return m.command.run(ctx);
}

describe("CommandRegistry.match", () => {
  const r = registry();
  test("alias with args", () => {
    const m = r.match("/q hi")!;
    expect(m.command.name).toBe("queue");
    expect(m.args).toBe("hi");
  });
  test("case-insensitive", () => {
    expect(r.match("/QUEUE hi")!.command.name).toBe("queue");
  });
  test("unknown and plain text give null", () => {
    expect(r.match("/unknown x")).toBeNull();
    expect(r.match("hello")).toBeNull();
  });
  test("args are trimmed, unless the trailing whitespace is kept for completion", () => {
    expect(r.match("/session load ")!.args).toBe("load");
    expect(r.match("/session load ", { keepTrailing: true })!.args).toBe("load ");
    expect(r.match("/session ", { keepTrailing: true })!.args).toBe("");
    expect(r.match("  /approval  session  ", { keepTrailing: true })!.args).toBe("session  ");
  });
  test("no args", () => {
    const m = r.match("/new")!;
    expect(m.command.name).toBe("new");
    expect(m.args).toBe("");
  });
  test("list returns all 19", () => {
    expect(r.list().map((c) => c.name).sort()).toEqual(["approval", "bg", "btw", "compact", "context", "deny", "goal", "help", "learn", "model", "new", "queue", "refresh", "resume", "session", "status", "steer", "stop", "undo"]);
  });
});

describe("register", () => {
  test("duplicate alias throws", () => {
    const r = registry();
    expect(() => r.register({ name: "x", aliases: ["q"], usage: "", description: "", run: async () => {} })).toThrow();
  });
  test("duplicate name throws", () => {
    const r = registry();
    expect(() => r.register({ name: "new", aliases: [], usage: "", description: "", run: async () => {} })).toThrow();
  });
});

describe("v1 commands", () => {
  test("new", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("new", "", router)).toBe("offloaded");
    expect(calls).toEqual(["new"]);
  });
  test("stop", async () => {
    expect(await run("stop", "", fakeRouter().router)).toBe("Stopped.");
    expect(await run("stop", "", fakeRouter({ stop: async () => "Nothing is running." }).router)).toBe("Nothing is running.");
  });
  test("stop passes an id argument through", async () => {
    const { router, calls } = fakeRouter();
    await run("stop", "a3f9", router);
    expect(calls).toEqual(["stop:a3f9"]);
  });
  test("compact", async () => {
    expect(await run("compact", "", fakeRouter().router)).toBe("Compacted.");
    expect(await run("compact", "", fakeRouter({ compact: async () => "nothing" }).router)).toBe("Nothing to compact yet.");
  });
  test("steer and queue", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("steer", "go left", router)).toBeUndefined();
    expect(await run("queue", "later", router)).toBeUndefined();
    expect(await run("q", "again", router)).toBeUndefined();
    expect(calls).toEqual(["steer:go left", "queue:later", "queue:again"]);
  });
  test("steer and queue usage on empty args", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("steer", "", router)).toBe("Usage: /steer <text>");
    expect(await run("queue", "", router)).toBe("Usage: /queue <text>");
    expect(calls).toEqual([]);
  });
  test("model passes args and returns text", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("model", "opus", router)).toBe("model says opus");
    expect(calls).toEqual(["model:opus"]);
  });
  test("help lists one line per command", async () => {
    const text = (await run("help", "", fakeRouter().router)) as string;
    const lines = text.split("\n");
    expect(lines).toHaveLength(19);
    expect(lines.some((l) => l.startsWith("/queue (/q) <text> — "))).toBe(true);
    expect(lines.some((l) => l.startsWith("/refresh — "))).toBe(true);
    expect(lines.some((l) => l.startsWith("/new "))).toBe(true);
    expect(lines).toContain("/approval [once|session|always] [<id>] — Approve the pending call");
    expect(lines.at(-1)!.startsWith("/help")).toBe(true);
    expect(lines.map((l) => l.split(/[ ]/)[0])).toEqual(["/stop", "/steer", "/queue", "/compact", "/model", "/session", "/new", "/bg", "/refresh", "/status", "/context", "/btw", "/goal", "/learn", "/resume", "/approval", "/deny", "/undo", "/help"]);
  });
});

describe("approval commands", () => {
  test("/approval defaults to once, is case-insensitive, rejects others", async () => {
    const { router, calls } = fakeRouter();
    await run("approval", "", router);
    await run("approval", "SESSION", router);
    expect(await run("approval", "maybe", router)).toBe("Usage: /approval [once|session|always] [<id>]");
    expect(calls).toEqual(["approve:once", "approve:session"]);
  });
  test("approval parses scope and id in either order of presence", async () => {
    const { router, calls } = fakeRouter();
    await run("approval", "session a3f9", router);
    await run("approval", "a3f9", router);
    await run("approval", "", router);
    expect(calls).toEqual(["approve:session:a3f9", "approve:once:a3f9", "approve:once"]);
    expect(await run("approval", "bogus", router)).toBe("Usage: /approval [once|session|always] [<id>]");
  });
  test("deny passes an id", async () => {
    const { router, calls } = fakeRouter();
    await run("deny", "a3f9", router);
    expect(calls).toEqual(["deny:a3f9"]);
  });
  test("/deny", async () => {
    const { router, calls } = fakeRouter();
    await run("deny", "", router);
    expect(calls).toEqual(["deny"]);
  });
});

describe("session commands", () => {
  const USAGE = "Usage: /session list | info <id> | load <id> | offload | redirect <id> | delete <id>";
  test("session subcommands dispatch", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("session", "list", router)).toBe("list");
    expect(await run("session", "info a3f9", router)).toBe("info");
    expect(await run("session", "load a3f9", router)).toBe("loaded");
    expect(await run("session", "offload", router)).toBe("offloaded");
    expect(await run("session", "redirect a3f9", router)).toBe("redirected");
    expect(await run("session", "delete a3f9", router)).toBe("deleted");
    expect(await run("session", "delete a3f9 confirm", router)).toBe("deleted");
    expect(calls).toEqual(["list", "info:a3f9", "load:a3f9", "new", "redirect:a3f9", "delete:a3f9:false", "delete:a3f9:true"]);
  });
  test("session usage on missing or unknown subcommand or missing id", async () => {
    const { router, calls } = fakeRouter();
    for (const a of ["", "bogus", "load", "info", "redirect", "delete"]) expect(await run("session", a, router)).toBe(USAGE);
    expect(calls).toEqual([]);
  });
  test("/new is the same as /session offload", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("new", "", router)).toBe("offloaded");
    expect(calls).toEqual(["new"]);
    expect(registry().match("/new")!.command.description).toBe("Same as /session offload");
  });
  test("/bg", async () => {
    const { router, calls } = fakeRouter();
    expect(await run("bg", "", router)).toBe("Usage: /bg <text>");
    expect(await run("bg", "do it", router)).toBe("bg");
    expect(calls).toEqual(["bg:do it"]);
  });
  test("complete suggests ids after load", () => {
    const api = fakeRouter({ sessionChoices: (p) => (p === "a3" ? [{ value: "a3f9", label: "a3f9  整理下周日程" }] : []) }).router;
    const session = registry().match("/session")!.command;
    expect(session.complete!("load a3", api)).toEqual([{ value: "load a3f9", label: "a3f9  整理下周日程" }]);
    expect(session.complete!("bogus a3", api)).toEqual([]);
  });
  test("complete for stop, deny and approval", () => {
    const api = fakeRouter({ sessionChoices: () => [{ value: "a3f9", label: "a3f9  t" }] }).router;
    const r = registry();
    expect(r.match("/stop")!.command.complete!("a", api)).toEqual([{ value: "a3f9", label: "a3f9  t" }]);
    expect(r.match("/deny")!.command.complete!("", api)).toEqual([{ value: "a3f9", label: "a3f9  t" }]);
    const ap = r.match("/approval")!.command;
    expect(ap.complete!("", api).map((c) => c.value)).toEqual(["once", "session", "always", "a3f9"]);
    expect(ap.complete!("se", api).map((c) => c.value)).toEqual(["session", "a3f9"]);
    expect(ap.complete!("session a", api)).toEqual([{ value: "session a3f9", label: "a3f9  t" }]);
  });
  test("/status, /context, /btw, /goal and /resume", async () => {
    const api = fakeRouter({ sessionChoices: (p) => (p.startsWith("a") || p === "" ? [{ value: "a3f9", label: "a3f9  Work" }] : []) });
    expect(await run("status", "", api.router)).toContain("This place:");
    expect(await run("context", "", api.router)).toContain("Context:");
    expect(await run("btw", "", api.router)).toBe("Usage: /btw <question>");
    expect(await run("btw", "what port?", api.router)).toBe("💬 btw\n\nanswer to what port?");
    expect(await run("goal", "", api.router)).toBe("goal:");
    expect(await run("goal", "ship feature", api.router)).toBe("goal:ship feature");
    expect(await run("learn", "", api.router)).toBe("learn:");
    expect(await run("learn", "canvas 登录", api.router)).toBe("learn:canvas 登录");
    expect(await run("resume", "", api.router)).toBe("list");
    expect(await run("resume", "a3f9", api.router)).toBe("loaded");
    expect(await run("resume", "a b", api.router)).toBe("Usage: /resume [id]");
    expect(api.calls).toEqual(["status", "context", "btw:what port?", "goal:", "goal:ship feature", "learn:", "learn:canvas 登录", "list", "load:a3f9"]);
    const resume = registry().match("/resume")!.command;
    expect(resume.complete!("", api.router)).toEqual([{ value: "a3f9", label: "a3f9  Work" }]);
    expect(resume.complete!("a3f9 ", api.router)).toEqual([]);
  });
});

describe("withIcon", () => {
  test("leads a reply with the icon, but not one that starts with an emoji", () => {
    expect(withIcon("📊", "Session: x")).toBe("📊 Session: x");
    expect(withIcon("🧩", "⚠️ failed")).toBe("⚠️ failed");
    expect(withIcon(undefined, "plain")).toBe("plain");
  });

  test("the chat commands carry their icons", () => {
    const registry = new CommandRegistry();
    for (const c of [...coreCommands(), ...sessionCommands()]) registry.register(c);
    registry.register(helpCommand(registry));
    const icons = Object.fromEntries(registry.list().map((c) => [c.name, c.icon]));
    expect(icons).toMatchObject({ status: "📊", refresh: "🔄", new: "🆕", model: "🤖", compact: "🗜️", help: "❓", stop: "⏹️" });
    // Listing commands and /context read as plain text: no icon.
    expect([icons.session, icons.resume, icons.context]).toEqual([undefined, undefined, undefined]);
  });
});

describe("/model completion", () => {
  test("completes from the catalog's lists without waiting, and asks a stale catalog to refresh", () => {
    let refreshes = 0;
    const models = {
      list: () => [{ id: "relay", name: "relay", custom: true, models: [{ id: "a/gpt-5", ref: "relay/a/gpt-5" }, { id: "b", ref: "relay/b" }] }],
      refreshIfStale: () => { refreshes++; },
    };
    const r = new CommandRegistry();
    for (const c of coreCommands({ models })) r.register(c);
    const m = r.match("/model gpt", { keepTrailing: true })!;
    expect(m.command.complete!(m.args, fakeRouter().router).map((i) => i.value)).toEqual(["relay/a/gpt-5"]);
    expect(refreshes).toBe(1);
  });

  test("without a catalog /model has no completion", () => {
    const r = new CommandRegistry();
    for (const c of coreCommands()) r.register(c);
    expect(r.match("/model")!.command.complete).toBeUndefined();
  });
});

test("/undo passes its arguments and completes recorded ids", async () => {
  const { router, calls } = fakeRouter();
  expect(await run("undo", "list", router)).toBe("undo:list");
  expect(await run("undo", "a1b2 force", router)).toBe("undo:a1b2 force");
  expect(calls).toEqual(["undo:list", "undo:a1b2 force"]);
  const command = undoCommands()[0]!;
  const choices = command.complete!("", fakeRouter({ undoChoices: (p) => [{ value: p || "a1b2", label: "a1b2  /tmp/a" }] }).router);
  expect(choices).toEqual([{ value: "a1b2", label: "a1b2  /tmp/a" }]);
});

describe("isRunCommand", () => {
  const m = (name: string, args: string) => ({ command: { name }, args });
  test("steer and queue always run; /skill runs only when it names a skill", () => {
    expect(isRunCommand(m("steer", "x"))).toBe(true);
    expect(isRunCommand(m("queue", ""))).toBe(true);
    expect(isRunCommand(m("skill", "alpha go"))).toBe(true);
    expect(isRunCommand(m("skill", "list"))).toBe(false);
    expect(isRunCommand(m("skill", "  "))).toBe(false);
    expect(isRunCommand(m("skill", "remove alpha"))).toBe(false);
    expect(isRunCommand(m("status", ""))).toBe(false);
    expect(isRunCommand(null)).toBe(false);
  });
});
