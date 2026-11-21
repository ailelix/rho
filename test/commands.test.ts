import { describe, expect, test } from "bun:test";
import { approvalCommands, CommandRegistry, helpCommand, plainApprovalAnswer, v1Commands, type CommandContext, type RouterApi } from "../src/gateway/commands.ts";
import type { Outgoing, Place } from "../src/gateway/platform.ts";

const place: Place = { platform: "discord", key: "c1", title: "t" };
const out = {} as Outgoing;

function fakeRouter(over: Partial<RouterApi> = {}) {
  const calls: string[] = [];
  const router: RouterApi = {
    offload: async () => { calls.push("new"); return "Started a fresh session."; },
    background: async (_p, t) => { calls.push(`bg:${t}`); return "bg"; },
    stop: async (_p, id) => { calls.push(id ? `stop:${id}` : "stop"); return "Stopped."; },
    steer: async (_p, _o, t) => { calls.push(`steer:${t}`); },
    queue: async (_p, _o, t) => { calls.push(`queue:${t}`); },
    compact: async () => { calls.push("compact"); return "compacted"; },
    model: async (_p, a) => { calls.push(`model:${a}`); return `model says ${a}`; },
    approve: async (_p, scope, id) => { calls.push(id ? `approve:${scope}:${id}` : `approve:${scope}`); },
    deny: async () => { calls.push("deny"); },
    load: async () => "loaded",
    redirect: async () => "redirected",
    deleteSession: async () => "deleted",
    listSessions: async () => "list",
    sessionInfo: async () => "info",
    sessionChoices: () => [],
    ...over,
  };
  return { router, calls };
}

function registry() {
  const r = new CommandRegistry();
  for (const c of v1Commands()) r.register(c);
  for (const c of approvalCommands()) r.register(c);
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
  test("no args", () => {
    const m = r.match("/new")!;
    expect(m.command.name).toBe("new");
    expect(m.args).toBe("");
  });
  test("list returns all 9", () => {
    expect(r.list().map((c) => c.name).sort()).toEqual(["approval", "compact", "deny", "help", "model", "new", "queue", "steer", "stop"]);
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
    expect(await run("new", "", router)).toBe("Started a fresh session.");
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
    expect(lines).toHaveLength(9);
    expect(lines.some((l) => l.startsWith("/queue (/q) <text> — "))).toBe(true);
    expect(lines.some((l) => l.startsWith("/new "))).toBe(true);
    expect(lines).toContain("/approval [once|session|always] — Approve the pending call");
    expect(lines.at(-1)!.startsWith("/help")).toBe(true);
    expect(lines.map((l) => l.split(/[ ]/)[0])).toEqual(["/new", "/stop", "/steer", "/queue", "/compact", "/model", "/approval", "/deny", "/help"]);
  });
});

describe("approval commands", () => {
  test("/approval defaults to once, is case-insensitive, rejects others", async () => {
    const { router, calls } = fakeRouter();
    await run("approval", "", router);
    await run("approval", "SESSION", router);
    expect(await run("approval", "maybe", router)).toBe("Usage: /approval [once|session|always]");
    expect(calls).toEqual(["approve:once", "approve:session"]);
  });
  test("/deny", async () => {
    const { router, calls } = fakeRouter();
    await run("deny", "", router);
    expect(calls).toEqual(["deny"]);
  });
});

describe("plainApprovalAnswer", () => {
  test("yes, no and neither", () => {
    for (const t of ["Yes.", "好", "可以！", " OK ", "好的"]) expect(plainApprovalAnswer(t)).toBe("once");
    for (const t of ["不行", "No", "拒绝", "nope!"]) expect(plainApprovalAnswer(t)).toBe("deny");
    for (const t of ["yes but use git", "", "maybe"]) expect(plainApprovalAnswer(t)).toBeNull();
  });
});
