import { sessionCommands } from "../../../src/gateway/session-commands.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageFlags } from "discord.js";
import { type Command, CommandRegistry, helpCommand, coreCommands } from "../../../src/gateway/commands.ts";
import type { Gateway, Outgoing, Place } from "../../../src/gateway/platform.ts";
import { log } from "../../../src/log.ts";
import { DiscordPlatform } from "../../../src/platforms/discord/platform.ts";

// The platform's discord.js handlers, driven with fake messages, channels and interactions (no connection).
const OWNER = "1";
const BOT = "99";
const runs = { maxTurns: 200, maxMinutes: 20, progressEvery: 10, progress: "default" as const, cleanupProgress: false, busyInput: "steer" as const, autoResume: true };

function fakeChannel(o: { dm?: boolean; thread?: boolean; starter?: string } = {}) {
  const sent: string[] = [];
  const channel = {
    id: "10",
    parentId: o.thread ? "5" : null,
    name: "general",
    isDMBased: () => !!o.dm,
    isThread: () => !!o.thread,
    isSendable: () => true,
    fetchStarterMessage: async () => (o.starter === undefined ? null : { content: o.starter }),
    send: async (m: { content?: string }) => {
      sent.push(m.content ?? "");
      return { edit: async () => {}, delete: async () => {} };
    },
    sendTyping: async () => {},
  };
  return { channel, sent };
}

type Received = { place: Place; out: Outgoing; text: string; images?: unknown };

function platform(
  onMessage: (r: Received) => Promise<void> = async () => {},
  isNewPlace = () => true,
  cron?: { byMessageId(id: string): { output: string } | undefined },
  extra: Command[] = [],
) {
  const commands = new CommandRegistry();
  for (const c of extra) commands.register(c);
  for (const c of coreCommands()) commands.register(c);
  for (const c of sessionCommands()) commands.register(c);
  commands.register(helpCommand(commands));
  const p = new DiscordPlatform({ tokenEnv: "T", token: "t", ownerId: OWNER, channels: ["10"] }, runs, commands, "/nonexistent/inbox", isNewPlace, cron);
  const received: Received[] = [];
  const gateway: Gateway = {
    message: async (place, out, text, images) => { const r = { place, out, text, images }; received.push(r); await onMessage(r); },
    answerApproval: async () => false, complete: () => [], commandList: () => [],
    status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
  };
  const internals = p as unknown as { client: unknown; gateway: Gateway; onMessage(m: unknown): Promise<void>; onInteraction(i: unknown): Promise<void> };
  internals.client = { user: { id: BOT }, channels: { fetch: async () => null } };
  internals.gateway = gateway;
  return { internals, received };
}

const message = (channel: unknown, content: string, seenOpts?: unknown[]) => ({
  author: { id: OWNER, bot: false },
  mentions: {
    has: (id: string, opts?: { ignoreEveryone?: boolean; ignoreRoles?: boolean }) => {
      if (opts !== undefined) seenOpts?.push(opts);
      const direct = content.includes(`<@${id}>`) || content.includes(`<@!${id}>`);
      if (direct) return true;
      if (!opts?.ignoreEveryone && content.includes("@everyone")) return true;
      if (!opts?.ignoreRoles && content.includes("<@&")) return true;
      return false;
    },
  },
  channel,
  content,
  attachments: new Map(),
  react: async () => {},
});

function interaction(channel: unknown, commandName: string, arg?: string, sub?: string, named: Record<string, string> = {}) {
  const calls: string[] = [];
  let deleted = false;
  const i = {
    user: { id: OWNER },
    channel,
    channelId: "10",
    commandName,
    options: { getString: (name: string) => name === "text" ? (arg ?? null) : (named[name] ?? null), getSubcommand: () => sub ?? null },
    reply: async () => { calls.push("reply"); },
    deferReply: async () => { calls.push("defer"); },
    editReply: async (m: { content: string }) => {
      if (deleted) throw new Error("Unknown Message");
      calls.push(`edit:${m.content}`);
    },
    deleteReply: async () => { deleted = true; calls.push("delete"); },
  };
  return { i, calls };
}

let warnings: string[];
const realWarn = log.warn;
beforeEach(() => { warnings = []; log.warn = (m: string) => { warnings.push(m); }; });
afterEach(() => { log.warn = realWarn; });

describe("messages", () => {
  test("a message with nothing to act on (a bare mention, a sticker) is ignored", async () => {
    const { internals, received } = platform();
    const { channel } = fakeChannel();
    await internals.onMessage(message(channel, `<@${BOT}>`));
    await internals.onMessage(message(channel, ""));
    expect(received).toEqual([]);
    await internals.onMessage(message(channel, `<@${BOT}> hi`));
    expect(received.map((r) => r.text)).toEqual(["hi"]);
  });

  test("a bare yes in a new thread is an ordinary message and gets the starter prefix", async () => {
    const { internals, received } = platform();
    const { channel } = fakeChannel({ thread: true, starter: "original post" });
    await internals.onMessage(message(channel, "好"));
    expect(received.map((r) => r.text)).toEqual(['[Thread started from: "original post"]\n\n好']);
  });

  test("the first message of a new thread gets the starter message; a typed command stays a command", async () => {
    const { internals, received } = platform();
    const { channel } = fakeChannel({ thread: true, starter: "original post" });
    await internals.onMessage(message(channel, "/new"));
    await internals.onMessage(message(channel, "what about this?"));
    expect(received.map((r) => r.text)).toEqual(["/new", '[Thread started from: "original post"]\n\nwhat about this?']);
  });

  test("ignores @everyone and role pings when checking bot mention", async () => {
    const { internals, received } = platform();
    const { channel } = fakeChannel();
    channel.id = "999"; // unconfigured guild channel: requires direct bot mention
    const opts: unknown[] = [];
    await internals.onMessage(message(channel, "@everyone heads up", opts));
    await internals.onMessage(message(channel, "<@&555> deploy", opts));
    expect(received).toEqual([]);
    await internals.onMessage(message(channel, `<@${BOT}> deploy`, opts));
    expect(received.map((r) => r.text)).toEqual(["deploy"]);
    expect(opts).toEqual([
      { ignoreEveryone: true, ignoreRoles: true },
      { ignoreEveryone: true, ignoreRoles: true },
      { ignoreEveryone: true, ignoreRoles: true },
    ]);
  });
});

describe("slash commands", () => {
  test("/queue on an idle place confirms at once; the run's reply goes to the channel without a warning", async () => {
    const { internals, received } = platform();
    const { channel, sent } = fakeChannel({ dm: true });
    const { i, calls } = interaction(channel, "queue", "later");
    await internals.onInteraction(i);
    expect(received.map((r) => r.text)).toEqual(["/queue later"]);
    await received[0]!.out.reply("the run's reply");
    expect(calls).toEqual(["defer", "edit:⏳ Queued."]);
    expect(sent).toEqual(["the run's reply"]);
    expect(warnings).toEqual([]);
  });

  test("/queue and /steer on a busy place confirm with the ack text", async () => {
    const queued = platform(async (r) => { await r.out.ack("queued"); });
    const q = interaction(fakeChannel({ dm: true }).channel, "q", "later");
    await queued.internals.onInteraction(q.i);
    expect(q.calls).toEqual(["defer", "edit:⏳ Queued."]);

    const steered = platform(async (r) => { await r.out.ack("steered"); });
    const s = interaction(fakeChannel({ dm: true }).channel, "steer", "left");
    await steered.internals.onInteraction(s.i);
    expect(s.calls).toEqual(["defer", "edit:↪️ Steered."]);
    expect(warnings).toEqual([]);
  });

  test("a command's text reply fills the deferred reply; a command with no reply deletes it", async () => {
    const replying = platform(async (r) => { await r.out.reply("Started a fresh session."); });
    const n = interaction(fakeChannel({ dm: true }).channel, "new");
    await replying.internals.onInteraction(n.i);
    expect(n.calls).toEqual(["defer", "edit:Started a fresh session."]);

    const silent = platform();
    const h = interaction(fakeChannel({ dm: true }).channel, "help");
    await silent.internals.onInteraction(h.i);
    expect(h.calls).toEqual(["defer", "delete"]);
  });

  test("a native subcommand and its text arrive as one command line", async () => {
    const { internals, received } = platform();
    const { channel } = fakeChannel({ dm: true });
    await internals.onInteraction(interaction(channel, "session", "abc confirm", "delete").i);
    await internals.onInteraction(interaction(channel, "session", undefined, "list").i);
    expect(received.map((r) => r.text)).toEqual(["/session delete abc confirm", "/session list"]);
  });

  test("a command that posted progress below its deferred reply sends its result at the bottom, not above", async () => {
    const p = platform(async (r) => {
      await r.out.detail?.("729f ✓ read: 1/SKILL.md");
      await r.out.reply("⚠️ Something went wrong: overloaded");
    });
    const { channel, sent } = fakeChannel({ dm: true });
    const n = interaction(channel, "install", "mattpocock/skills");
    await p.internals.onInteraction(n.i);
    expect(n.calls).toEqual(["defer", "edit:↓ The result is below."]);
    expect(sent.at(-1)).toBe("⚠️ Something went wrong: overloaded");
    expect(warnings).toEqual([]);
  });

  const slow: Command = {
    name: "slow", aliases: [], usage: "<x>", description: "slow", run: async () => undefined,
    started: (a) => `⏳ Working on ${a}…`,
  };

  test("a command with start text fills the deferred reply at once; the result goes below when progress was posted", async () => {
    const p = platform(async (r) => {
      await r.out.detail?.("📖 read: a");
      await r.out.reply("✅ Done");
    }, () => true, undefined, [slow]);
    const { channel, sent } = fakeChannel({ dm: true });
    const n = interaction(channel, "slow", "thing");
    await p.internals.onInteraction(n.i);
    expect(n.calls).toEqual(["defer", "edit:⏳ Working on thing…"]);
    expect(sent.at(-1)).toBe("✅ Done");
  });

  test("with nothing posted below, the result replaces the start text", async () => {
    const p = platform(async (r) => { await r.out.reply("✅ Done"); }, () => true, undefined, [slow]);
    const n = interaction(fakeChannel({ dm: true }).channel, "slow", "thing");
    await p.internals.onInteraction(n.i);
    expect(n.calls).toEqual(["defer", "edit:⏳ Working on thing…", "edit:✅ Done"]);
  });
});


describe("cron output", () => {
  test("post sends into the place's channel with no pings and returns the ids", async () => {
    const sent: { content: string; allowedMentions: unknown }[] = [];
    const { internals } = platform();
    internals.client = {
      user: { id: BOT },
      channels: { fetch: async (id: string) => id === "123" ? {
        isSendable: () => true,
        send: async (m: { content: string; allowedMentions: unknown }) => { sent.push(m); return { id: `s-${sent.length}` }; },
      } : null },
    };
    const ids = await (internals as unknown as { post(p: string, t: string): Promise<string[]> }).post("discord:dm-123", "the disk is full");
    expect(ids).toEqual(["s-1"]);
    expect(sent[0]!.content).toBe("the disk is full");
    expect(sent[0]!.allowedMentions).toEqual({ parse: [] });
  });

  test("posting to a place that is gone returns [] and warns", async () => {
    const { internals } = platform();
    const ids = await (internals as unknown as { post(p: string, t: string): Promise<string[]> }).post("discord:dm-999", "x");
    expect(ids).toEqual([]);
    expect(warnings.join(" ")).toContain("the channel is gone");
  });

  test("a reply to a cron message carries that output as context, once", async () => {
    const outputs: (string | undefined)[] = [];
    const { internals } = platform(async () => {}, () => true, {
      byMessageId: (id: string) => (id === "cron-msg" ? { output: "the disk is full" } : undefined),
    });
    internals.gateway = {
      message: async (_p: Place, _o: Outgoing, _t: string, _i?: unknown, quoted?: string) => { outputs.push(quoted); },
      answerApproval: async () => false, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
    } as unknown as Gateway;
    const { channel } = fakeChannel({ dm: true });
    const reply = (messageId: string) => ({
      ...message(channel, "what does that mean?"),
      reference: { messageId },
    });
    await internals.onMessage(reply("cron-msg"));
    await internals.onMessage(reply("other-msg"));
    expect(outputs).toEqual(["the disk is full", undefined]);
  });
});

test("/skill leaves the real run's progress open", async () => {
  const finished: boolean[] = [];
  const { internals } = platform(async (r) => {
    r.out.finishProgress = async (ok) => { finished.push(ok); };
  }, () => true, undefined, [{ name: "skill", aliases: [], usage: "<name> [task]", description: "Run a skill", run: async () => {} }]);
  await internals.onMessage(message(fakeChannel({ dm: true }).channel, "/skill alpha go"));
  expect(finished).toEqual([]);
});

describe("outgoing and autocomplete", () => {
  test("outgoing posts to a dm by place id", async () => {
    const { internals } = platform();
    const fetched: string[] = [];
    const sent: string[] = [];
    internals.client = {
      user: { id: BOT },
      channels: { fetch: async (id: string) => { fetched.push(id); return { isSendable: () => true, send: async (m: { content: string }) => { sent.push(m.content); return { id: "s" }; } }; } },
    };
    const out = (internals as unknown as { outgoing(p: string): Outgoing | undefined }).outgoing("discord:dm-9")!;
    await out.reply("x");
    expect(fetched).toEqual(["9"]);
    expect(sent).toEqual(["x"]);
    expect((internals as unknown as { outgoing(p: string): Outgoing | undefined }).outgoing("tui:tui")).toBeUndefined();
  });

  test("autocomplete responds with at most 25 choices", async () => {
    const { internals } = platform();
    internals.gateway = {
      message: async () => {}, answerApproval: async () => false, commandList: () => [],
      complete: (t) => Array.from({ length: 40 }, (_, n) => ({ value: `${t}${n}`, label: "L".repeat(150) })),
      status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
    };
    let responded: { name: string; value: string }[] = [];
    await (internals as unknown as { onAutocomplete(i: unknown): Promise<void> }).onAutocomplete({
      user: { id: OWNER }, commandName: "stop", options: { getFocused: () => "a" },
      respond: async (c: { name: string; value: string }[]) => { responded = c; },
    });
    expect(responded).toHaveLength(25);
    expect(responded[0]).toEqual({ name: "L".repeat(100), value: "/stop a0" });
  });
});

test("/skill registers name/task, joins interactions, and autocompletes each option", async () => {
  const skill: Command = {
    name: "skill", aliases: [], usage: "<name> [task]", description: "Run, list or remove skills",
    complete: () => [], run: async () => {},
  };
  const mcp: Command = {
    name: "mcp", aliases: [], usage: "list | remove <name>", description: "Manage MCP",
    subcommands: [{ name: "list", description: "List MCP" }, { name: "remove", description: "Remove MCP", arg: "<name>" }],
    run: async () => {},
  };
  const { internals, received } = platform(async () => {}, () => true, undefined, [skill, mcp]);
  type Definition = { name: string; options: { name: string; type: number; description: string; required?: boolean; autocomplete?: boolean }[] };
  let definitions: Definition[] = [];
  internals.client = { user: { id: BOT }, application: { commands: { set: async (defs: Definition[]) => { definitions = defs; } } } };
  // The tests intentionally drive the private Discord transport boundaries without a live client.
  const privateInternals = internals as unknown as {
    registerCommands(): Promise<void>;
    onAutocomplete(i: unknown): Promise<void>;
  };
  await privateInternals.registerCommands();
  expect(definitions.find((def) => def.name === "skill")?.options).toEqual([
    { name: "name", description: "Skill name", type: 3, required: true, autocomplete: true },
    { name: "task", description: "Task", type: 3, required: false, autocomplete: true },
  ]);
  expect(definitions.find((def) => def.name === "mcp")?.options.map((option) => option.type)).toEqual([1, 1]);

  const { channel } = fakeChannel({ dm: true });
  await internals.onInteraction(interaction(channel, "skill", undefined, undefined, { name: "alpha", task: "go" }).i);
  await internals.onInteraction(interaction(channel, "skill", undefined, undefined, { name: "alpha" }).i);
  expect(received.map((entry) => entry.text)).toEqual(["/skill alpha go", "/skill alpha"]);

  const queries: string[] = [];
  internals.gateway.complete = (text) => {
    queries.push(text);
    if (text === "/skill al") return [{ value: "alpha", label: "alpha — does a" }];
    if (text === "/skill remove a") return [{ value: "remove alpha", label: "alpha" }];
    if (text === "/skill ") return Array.from({ length: 30 }, (_, i) => ({ value: `${"v".repeat(120)}${i}`, label: "n".repeat(120) }));
    return [];
  };
  const respondTo = async (focused: { name: string; value: string }, nameValue?: string) => {
    let choices: { name: string; value: string }[] = [];
    await privateInternals.onAutocomplete({
      user: { id: OWNER }, commandName: "skill",
      options: { getFocused: () => focused, getString: (name: string) => name === "name" ? (nameValue ?? null) : null },
      respond: async (next: { name: string; value: string }[]) => { choices = next; },
    });
    return choices;
  };
  expect(await respondTo({ name: "name", value: "al" })).toEqual([{ name: "alpha — does a", value: "alpha" }]);
  expect(await respondTo({ name: "task", value: "a" }, "remove")).toEqual([{ name: "alpha", value: "alpha" }]);
  expect(await respondTo({ name: "task", value: "" }, "alpha")).toEqual([]);
  const long = await respondTo({ name: "name", value: "" });
  expect(long).toHaveLength(25);
  for (const choice of long) {
    expect(choice.name).toHaveLength(100);
    expect(choice.value).toHaveLength(100);
  }
  expect(queries).toEqual(["/skill al", "/skill remove a", "/skill "]);
});

describe("approval buttons", () => {
  function button(id: string, userId: string) {
    const calls: string[] = [];
    const i = {
      customId: id,
      user: { id: userId },
      reply: async (m: { content: string; ephemeral?: boolean }) => { calls.push(`reply:${m.content}`); },
      deferUpdate: async () => { calls.push("defer"); },
      followUp: async (m: { content: string; ephemeral?: boolean }) => { calls.push(`followUp:${m.content}`); },
    };
    return { i, calls };
  }

  test("a stale button answers nothing and says so, ephemerally", async () => {
    const answers: string[] = [];
    const { internals } = platform();
    internals.gateway = { message: async () => {}, answerApproval: async (id, choice) => { answers.push(`${id}:${choice}`); return false; }, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }) };
    const b = button("rho-approval:old-id:once", OWNER);
    await (internals as unknown as { onButton(i: unknown): Promise<void> }).onButton(b.i);
    expect(answers).toEqual(["old-id:once"]);
    expect(b.calls).toContain("followUp:This approval is no longer pending.");
  });

  test("a live button answers the prompt and shows no message", async () => {
    const answers: string[] = [];
    const { internals } = platform();
    internals.gateway = { message: async () => {}, answerApproval: async (id, choice) => { answers.push(`${id}:${choice}`); return true; }, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }) };
    const b = button("rho-approval:live-id:deny", OWNER);
    await (internals as unknown as { onButton(i: unknown): Promise<void> }).onButton(b.i);
    expect(answers).toEqual(["live-id:deny"]);
    expect(b.calls).toEqual(["defer"]);
  });

  test("someone other than the owner gets Not for you", async () => {
    const answers: string[] = [];
    const { internals } = platform();
    internals.gateway = { message: async () => {}, answerApproval: async (id, choice) => { answers.push(`${id}:${choice}`); return true; }, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }) };
    const b = button("rho-approval:live-id:once", "999");
    await (internals as unknown as { onButton(i: unknown): Promise<void> }).onButton(b.i);
    expect(answers).toEqual([]);
    expect(b.calls).toEqual(["reply:Not for you."]);
  });

  test("a button whose id is not an approval is ignored", async () => {
    const { internals } = platform();
    const b = button("other:abc:once", OWNER);
    await (internals as unknown as { onButton(i: unknown): Promise<void> }).onButton(b.i);
    expect(b.calls).toEqual([]);
  });
});

test("a Discord channel Outgoing asks a secret", async () => {
  // A fake client whose channels answer sends; the platform's outgoing(placeId).secret posts the
  // button message and the modal flow resolves it.
  const sent: { content: string; components: unknown[] }[] = [];
  const channel = {
    isSendable: () => true,
    send: async (o: { content: string; components: unknown[] }) => { sent.push(o); return { id: "m1", edit: async () => {} }; },
  };
  const client = { channels: { fetch: async () => channel }, login: async () => {}, once: () => {}, on: () => {}, destroy: async () => {} };
  const p = new DiscordPlatform({ tokenEnv: "T", token: "t", ownerId: "1", channels: [] }, runs, new CommandRegistry(), "/tmp/inbox", () => true);
  // A fake client, injected where the real login would make one.
  Reflect.set(p, "client", client);
  const out = p.outgoing("discord:dm-9")!;
  const asked = out.secret!("DOCS_TOKEN");
  await new Promise((r) => setTimeout(r, 5)); // the send happens after the channel resolves
  expect(sent.length).toBe(1);
  expect(sent[0]!.content).toContain("DOCS_TOKEN");
  // The modal's submission resolves the ask: drive the private map the way onModal does.
  const asks = p["secretAsks"] as Map<string, { resolve(v: string | undefined): void }>;
  const id = [...asks.keys()][0]!;
  asks.get(id)!.resolve("sekrit");
  expect(await asked).toBe("sekrit");
});

test("a message session's Outgoing asks a secret in its own channel", async () => {
  let captured: Outgoing | undefined;
  const { internals } = platform(async (r) => { captured = r.out; });
  const { channel, sent } = fakeChannel({ dm: true });
  await internals.onMessage(message(channel, "hello"));
  expect(captured).toBeDefined();
  expect(typeof captured!.secret).toBe("function");
  const asked = captured!.secret!("DOCS_TOKEN");
  await new Promise((r) => setTimeout(r, 5));
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("DOCS_TOKEN");
  const asks = (internals as unknown as { secretAsks: Map<string, { resolve(v: string | undefined): void }> }).secretAsks;
  const id = [...asks.keys()][0]!;
  asks.get(id)!.resolve("sekrit");
  expect(await asked).toBe("sekrit");
});

test("D1: approval posts fullDetail messages before the prompt message", async () => {
  const { internals } = platform();
  const { channel, sent } = fakeChannel({ dm: true });
  const out = (internals as unknown as { channelOutgoing(ch: unknown): Outgoing }).channelOutgoing(channel);
  const full = Array.from({ length: 80 }, (_, i) => `lib/file-${i}.js (100)`).join("\n") + "\n" + "x".repeat(1200);
  await out.approval({
    id: "p1",
    tool: "install",
    detail: "compact prompt\n(full list above)",
    fullDetail: full,
    reasons: ["installs a skill or server"],
    alwaysRules: [],
    choices: ["once", "deny"],
  });
  expect(sent.length).toBeGreaterThanOrEqual(3);
  for (const m of sent.slice(0, -1)) expect(m.length).toBeLessThanOrEqual(1900);
  expect(sent.slice(0, -1).join("\n")).toContain("lib/file-0.js (100)");
  expect(sent.slice(0, -1).join("\n")).toContain("lib/file-79.js (100)");
  expect(sent.at(-1)!).toContain("compact prompt");
});

test("re-fix wave (B-M1): a full detail over 5 chunks is one message with install-list.txt attached", async () => {
  const { internals } = platform();
  const posted: { content?: string; files?: unknown[] }[] = [];
  const channel = {
    ...fakeChannel({ dm: true }).channel,
    send: async (m: { content?: string; files?: unknown[] }) => { posted.push(m); return { edit: async () => {}, delete: async () => {} }; },
  };
  const out = (internals as unknown as { channelOutgoing(ch: unknown): Outgoing }).channelOutgoing(channel);
  const full = Array.from({ length: 256 * 1024 / 64 }, (_, i) => `lib/${String(i).padStart(8, "0")}-${"x".repeat(45)}.js (1)`).join("\n");
  expect(full.length).toBeGreaterThan(250 * 1024);
  await out.approval({ id: "p1", tool: "install", detail: "compact\n(full list above)", fullDetail: full, reasons: ["installs a skill or server"], alwaysRules: [], choices: ["once", "deny"] });
  expect(posted.length).toBe(2);
  expect(posted[0]!.content).toBe("Full list attached.");
  expect(posted[0]!.files?.length).toBe(1);
  const file = posted[0]!.files![0] as { name?: string; attachment?: unknown };
  expect(file.name).toBe("install-list.txt");
  expect(Buffer.from(file.attachment as Buffer).toString("utf8")).toBe(full);
  expect(posted[1]!.content).toContain("compact");

  // Five chunks or fewer are posted as fenced messages.
  posted.length = 0;
  const few = Array.from({ length: 200 }, (_, i) => `lib/file-${i}.js (100)`).join("\n");
  await out.approval({ id: "p2", tool: "install", detail: "compact", fullDetail: few, reasons: ["r"], alwaysRules: [], choices: ["once", "deny"] });
  expect(posted.length).toBeGreaterThan(2);
  expect(posted.length).toBeLessThanOrEqual(6);
  for (const m of posted.slice(0, -1)) expect(m.content!.startsWith("```\n")).toBe(true);
});

test("an unrelated command does not reset another sink's active run", async () => {
  const { internals } = platform();
  const ops: string[] = [];
  const channel = {
    ...fakeChannel({ dm: true }).channel,
    send: async (m: { content?: string }) => {
      ops.push(`send:${m.content ?? ""}`);
      return { edit: async (x: { content?: string }) => { ops.push(`edit:${x.content ?? ""}`); }, delete: async () => {} };
    },
  };
  // Two ordinary command sinks must share status, not ownership of the active run's handle.
  const privateInternals = internals as unknown as { channelOutgoing(ch: unknown): Outgoing };
  const active = privateInternals.channelOutgoing(channel);
  const unrelated = privateInternals.channelOutgoing(channel);
  await active.progress("turn 1");
  await unrelated.finishProgress(true);
  await active.progress("turn 2");
  await active.finishProgress(false);
  expect(ops).toEqual(["send:turn 1", "edit:turn 2"]);
});

test("Discord status views cannot apply out of order", async () => {
  const { internals } = platform();
  const ops: string[] = [];
  const channel = {
    ...fakeChannel({ dm: true }).channel,
    send: async (m: { content?: string }) => {
      ops.push(`send:${m.content ?? ""}`);
      return { edit: async (x: { content?: string }) => { ops.push(`edit:${x.content ?? ""}`); }, delete: async () => {} };
    },
  };
  let releaseFirst!: () => void;
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let fetches = 0;
  internals.client = { user: { id: BOT }, channels: { fetch: async () => { if (++fetches === 1) await first; return channel; } } };
  // The event sink owns the message; two independent public sinks reverse resolution on purpose.
  const privateInternals = internals as unknown as {
    channelOutgoing(ch: unknown): Outgoing;
    outgoing(place: string): Outgoing | undefined;
  };
  const active = privateInternals.channelOutgoing(channel);
  await active.progress("turn");
  const view = (text: string): Parameters<NonNullable<Outgoing["status"]>>[0] => ({
    model: "p/a", contextTokens: null, contextWindow: null, plan: [{ text, status: "in_progress" }],
  });
  privateInternals.outgoing("discord:dm-9")!.status?.(view("OLD"));
  privateInternals.outgoing("discord:dm-9")!.status?.(view("NEW"));
  await Bun.sleep(0);
  releaseFirst();
  await Bun.sleep(10);
  await active.finishProgress(false);
  const last = ops.at(-1) ?? "";
  expect(last).toContain("NEW");
  expect(last).not.toContain("OLD");
});

test("a Discord status update edits the current progress header", async () => {
  const { internals } = platform();
  const ops: string[] = [];
  const channel = {
    ...fakeChannel({ dm: true }).channel,
    send: async (m: { content?: string }) => {
      ops.push(`send:${m.content ?? ""}`);
      return { edit: async (x: { content?: string }) => { ops.push(`edit:${x.content ?? ""}`); }, delete: async () => {} };
    },
  };
  internals.client = { user: { id: BOT }, channels: { fetch: async () => channel } };
  // The event sink runs the progress message; Router status arrives through a separate public sink.
  const privateInternals = internals as unknown as {
    channelOutgoing(ch: unknown): Outgoing;
    outgoing(place: string): Outgoing | undefined;
  };
  const eventOut = privateInternals.channelOutgoing(channel);
  const publicOut = privateInternals.outgoing("discord:dm-9")!;
  await eventOut.progress("1/200: write");
  publicOut.status?.({
    model: "p/a",
    contextTokens: null,
    contextWindow: null,
    plan: [{ text: "write", status: "in_progress" }],
  });
  await Bun.sleep(0);
  await eventOut.finishProgress(false);
  expect(ops).toEqual(["send:1/200: write", "edit:TODO · 0/1\n└─ ■ write\n1/200: write"]);
});

test("Plan 4: outgoing().detail, registerCommands (status/resume), and command detail finishProgress", async () => {
  const { internals } = platform();
  const ops: string[] = [];
  const channel = {
    ...fakeChannel({ dm: true }).channel,
    send: async (m: { content?: string }) => {
      ops.push(`send:${m.content ?? ""}`);
      return { edit: async (x: { content?: string }) => { ops.push(`edit:${x.content ?? ""}`); }, delete: async () => { ops.push("delete"); } };
    },
  };
  let setDefs: { name: string; options: { name: string; autocomplete?: boolean }[] }[] = [];
  internals.client = {
    user: { id: BOT },
    application: { commands: { set: async (d: typeof setDefs) => { setDefs = d; } } },
    channels: { fetch: async () => channel },
  };
  await (internals as unknown as { registerCommands(): Promise<void> }).registerCommands();
  expect(setDefs.find((d) => d.name === "status")?.options).toEqual([]);
  expect(setDefs.find((d) => d.name === "context")?.options).toEqual([]);
  expect(setDefs.find((d) => d.name === "resume")?.options[0]?.autocomplete).toBe(true);
  // A command with subcommands registers them, and what follows one is plain text: required when named, never completed.
  expect(setDefs.find((d) => d.name === "session")?.options).toEqual(expect.arrayContaining([
    { name: "list", description: "List sessions", type: 1, options: [] },
    { name: "delete", description: "Delete a session", type: 1, options: [{ name: "text", description: "<id> [confirm]", type: 3, required: true }] },
  ]));

  const out = (internals as unknown as { outgoing(p: string): Outgoing | undefined }).outgoing("discord:dm-9")!;
  await out.detail?.("✓ read: moved.ts");
  await out.detail?.("✓ read: throttled.ts");
  await out.finishProgress(false);
  expect(ops).toEqual(["send:✓ read: moved.ts", "edit:✓ read: moved.ts\n✓ read: throttled.ts"]);

  // Non-run command (e.g., /status or /install) flushes trailing throttled detail lines on completion.
  ops.length = 0;
  const cmdPlat = platform(async (r) => {
    await r.out.detail?.("a3f9 ✓ stage: pkg");
    await r.out.detail?.("a3f9 ✓ read: SKILL.md");
    await r.out.reply("Installed.");
  });
  cmdPlat.internals.client = internals.client;
  await cmdPlat.internals.onMessage(message(channel, "/status"));
  expect(ops).toContain("edit:a3f9 ✓ stage: pkg\na3f9 ✓ read: SKILL.md");
});

describe("the model picker", () => {
  const lists = [{ id: "relay", name: "relay", custom: true, models: [{ id: "a", ref: "relay/a" }, { id: "b", ref: "relay/b" }] }];

  function withModels() {
    const made = platform();
    const forced: boolean[] = [];
    made.internals.gateway.models = async (o) => { forced.push(Boolean(o?.force)); return lists; };
    const internals = made.internals as unknown as {
      onSelect(i: unknown): Promise<void>;
      onButton(i: unknown): Promise<void>;
      pickers: Map<string, unknown>;
    };
    return { ...made, picker: internals, forced };
  }

  function component(customId: string, values: string[] = [], user = OWNER) {
    const calls: { kind: string; content?: string; components?: unknown[] }[] = [];
    const i = {
      user: { id: user },
      customId,
      values,
      deferred: false,
      replied: false,
      reply: async (m: { content: string }) => { calls.push({ kind: "reply", content: m.content }); },
      update: async (m: { content: string; components: unknown[] }) => { calls.push({ kind: "update", ...m }); },
      deferUpdate: async () => { i.deferred = true; calls.push({ kind: "deferUpdate" }); },
      editReply: async (m: { content: string; components: unknown[] }) => { calls.push({ kind: "edit", ...m }); },
    };
    return { i, calls };
  }

  test("a typed /model with no argument posts a picker instead of running the command", async () => {
    const { internals, received, picker } = withModels();
    const { channel, sent } = fakeChannel();
    await internals.onMessage(message(channel, "/model"));
    expect(received).toEqual([]);
    expect(sent[0]).toContain("Model: **p/a**");
    expect(picker.pickers.size).toBe(1);
  });

  test("picking a model runs /model <ref> for the place, and the picker becomes its answer", async () => {
    const { internals, received, picker } = withModels();
    const { channel } = fakeChannel();
    await internals.onMessage(message(channel, "/model"));
    const id = [...picker.pickers.keys()][0]!;
    received.length = 0;
    const answered: string[] = [];
    const { i, calls } = component(`mp:${id}:model`, ["1"]);
    const realMessage = internals.gateway.message;
    internals.gateway.message = async (place, out, text) => { await realMessage(place, out, text); await out.reply(`Model for this session: ${text.slice(7)}`); answered.push(text); };
    await picker.onSelect(i);
    expect(answered).toEqual(["/model relay/b"]);
    expect(received[0]!.place.key).toBe("channel-10");
    expect(calls.at(-1)).toMatchObject({ kind: "edit", content: "Model for this session: relay/b", components: [] });
    // Used up: another click says it expired.
    const again = component(`mp:${id}:model`, ["0"]);
    await picker.onSelect(again.i);
    expect(again.calls[0]!.content).toContain("expired");
  });

  test("refresh forces the lists; only the owner can use a picker", async () => {
    const { internals, picker, forced } = withModels();
    const { channel } = fakeChannel();
    await internals.onMessage(message(channel, "/model"));
    const id = [...picker.pickers.keys()][0]!;
    await picker.onButton(component(`mp:${id}:refresh`).i);
    expect(forced).toEqual([false, true]);
    const stranger = component(`mp:${id}:next`, [], "2");
    await picker.onButton(stranger.i);
    expect(stranger.calls[0]!.content).toBe("Not for you.");
  });

  test("voice-flag attachment is transcribed while ordinary audio is not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rho-disc-"));
    const srv = Bun.serve({ port: 0, fetch: () => new Response(new Uint8Array([1, 2, 3])) });
    try {
      const transcribed: string[] = [];
      const commands = new CommandRegistry();
      for (const c of coreCommands()) commands.register(c);
      const p = new DiscordPlatform(
        { tokenEnv: "T", token: "t", ownerId: OWNER, channels: ["10"] },
        runs,
        commands,
        join(dir, "inbox"),
        () => true,
        undefined,
        undefined,
        async (a) => {
          transcribed.push(a.name);
          return "discord voice";
        },
      );
      const received: Received[] = [];
      const internals = p as unknown as { client: unknown; gateway: Gateway; onMessage(m: unknown): Promise<void> };
      internals.client = { user: { id: BOT }, channels: { fetch: async () => null } };
      internals.gateway = {
        message: async (place, out, text, images) => { received.push({ place, out, text, images }); },
        answerApproval: async () => false, complete: () => [], commandList: () => [],
        status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }),
      };
      const { channel } = fakeChannel({ dm: true });
      const url = `http://127.0.0.1:${srv.port}/audio.ogg`;

      await internals.onMessage({
        ...message(channel, ""),
        flags: { has: (f: number) => f === MessageFlags.IsVoiceMessage },
        attachments: new Map([["1", { name: "voice-message.ogg", contentType: "audio/ogg", size: 3, url }]]),
      });
      await internals.onMessage({
        ...message(channel, ""),
        flags: { has: () => false },
        attachments: new Map([["2", { name: "song.mp3", contentType: "audio/mpeg", size: 3, url }]]),
      });

      expect(transcribed).toEqual(["voice-message.ogg"]);
      expect(received[0]!.text).toContain("[Attachment saved:");
      expect(received[0]!.text).toContain("[Voice message] discord voice");
      expect(received[1]!.text).toContain("[Attachment saved:");
      expect(received[1]!.text).not.toContain("[Voice message]");
    } finally {
      srv.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
