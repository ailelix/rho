import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  ApiError,
  MediaFileType,
  type QQBotEventMap,
  type QQBotInboundMessage,
  type QQBotOptions,
  type ReplyTarget,
} from "@tencent-connect/qqbot-nodejs";
import { CommandRegistry, coreCommands } from "../../../src/gateway/commands.ts";
import type { Gateway, Outgoing, Place } from "../../../src/gateway/platform.ts";
import { log } from "../../../src/log.ts";
import { QqPlatform, type QqBotClient, type QqPlatformOptions } from "../../../src/platforms/qq/platform.ts";

type MediaOptions = Parameters<QqBotClient["sendMedia"]>[0];
type Received = { place: Place; out: Outgoing; text: string; images?: ImageContent[]; quoted?: string };

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MESSAGE_TIME_MS = Date.parse("2026-01-01T00:00:00Z");

class FakeQqBot implements QqBotClient {
  readonly texts: { target: ReplyTarget; content: string; markdown?: true }[] = [];
  readonly media: MediaOptions[] = [];
  readonly typing: ReplyTarget[] = [];
  readonly typingSeconds: (number | undefined)[] = [];
  startCalls = 0;
  stopCalls = 0;
  sendError: unknown;
  private nextId = 0;
  ignoreStop = false;
  private readonly runs: { resolve: () => void; reject: (e: Error) => void }[] = [];
  private readonly readyHandlers = new Set<QQBotEventMap["ready"]>();
  private readonly resumedHandlers = new Set<QQBotEventMap["resumed"]>();
  private readonly errorHandlers = new Set<QQBotEventMap["error"]>();
  private readonly messageHandlers = new Set<QQBotEventMap["message"]>();

  constructor(
    public autoReady = true,
    public startError?: Error,
  ) {}

  on<K extends keyof QQBotEventMap>(event: K, handler: QQBotEventMap[K]): this {
    if (event === "ready") this.readyHandlers.add(handler as QQBotEventMap["ready"]);
    else if (event === "resumed") this.resumedHandlers.add(handler as QQBotEventMap["resumed"]);
    else if (event === "error") this.errorHandlers.add(handler as QQBotEventMap["error"]);
    else if (event === "message") this.messageHandlers.add(handler as QQBotEventMap["message"]);
    return this;
  }

  off<K extends keyof QQBotEventMap>(event: K, handler: QQBotEventMap[K]): this {
    if (event === "ready") this.readyHandlers.delete(handler as QQBotEventMap["ready"]);
    else if (event === "resumed") this.resumedHandlers.delete(handler as QQBotEventMap["resumed"]);
    else if (event === "error") this.errorHandlers.delete(handler as QQBotEventMap["error"]);
    else if (event === "message") this.messageHandlers.delete(handler as QQBotEventMap["message"]);
    return this;
  }

  async start(_signal?: AbortSignal): Promise<void> {
    this.startCalls++;
    if (this.startError) throw this.startError;
    if (this.autoReady) queueMicrotask(() => this.emitReady());
    const pending = Promise.withResolvers<void>();
    const handle = { resolve: pending.resolve, reject: pending.reject };
    this.runs.push(handle);
    try {
      await pending.promise;
    } finally {
      const index = this.runs.indexOf(handle);
      if (index >= 0) this.runs.splice(index, 1);
    }
  }

  stop(): void {
    this.stopCalls++;
    if (this.ignoreStop) return;
    for (const run of [...this.runs]) run.resolve();
  }

  get handlerCount(): number {
    return this.readyHandlers.size + this.resumedHandlers.size + this.errorHandlers.size + this.messageHandlers.size;
  }

  rejectRun(index: number, error: Error): void {
    this.runs[index]?.reject(error);
  }

  async sendText(target: ReplyTarget, content: string): Promise<{ id: string; timestamp: number; ext_info: { ref_idx: string } }> {
    if (this.sendError) throw this.sendError;
    this.texts.push({ target: { ...target }, content });
    const id = `out-${++this.nextId}`;
    return { id, timestamp: 1, ext_info: { ref_idx: `ref-${id}` } };
  }

  async sendMarkdown(target: ReplyTarget, content: string): Promise<{ id: string; timestamp: number; ext_info: { ref_idx: string } }> {
    if (this.sendError) throw this.sendError;
    this.texts.push({ target: { ...target }, content, markdown: true });
    const id = `out-${++this.nextId}`;
    return { id, timestamp: 1, ext_info: { ref_idx: `ref-${id}` } };
  }

  async sendMedia(options: MediaOptions) {
    if (this.sendError) throw this.sendError;
    this.media.push(options);
    const id = `out-${++this.nextId}`;
    return {
      upload: { file_uuid: `uuid-${id}`, file_info: `file-${id}`, ttl: 100 },
      message: { id, timestamp: 1, ext_info: { ref_idx: `ref-${id}` } },
    };
  }

  async sendTyping(target: ReplyTarget, durationSec?: number): Promise<{ refIdx: string }> {
    this.typing.push({ ...target });
    this.typingSeconds.push(durationSec);
    return { refIdx: "typing-ref" };
  }

  emitReady(): void {
    for (const handler of this.readyHandlers) handler({});
  }

  async emitMessage(msg: QQBotInboundMessage): Promise<void> {
    const ctx = {} as Parameters<QQBotEventMap["message"]>[0];
    for (const handler of [...this.messageHandlers]) await handler(ctx, msg);
  }
}

let dir: string;
let running: QqPlatform | null = null;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-qq-")); });
afterEach(async () => {
  await running?.stop();
  running = null;
  rmSync(dir, { recursive: true, force: true });
});

function c2c(text = "hello", options: { sender?: string; id?: string; msgIdx?: string; refMsgIdx?: string; attachments?: QQBotInboundMessage["attachments"] } = {}): QQBotInboundMessage {
  const sender = options.sender ?? "C2C-OWNER";
  const id = options.id ?? "in-1";
  return {
    rawEventType: "C2C_MESSAGE_CREATE",
    kind: "c2c",
    senderId: sender,
    senderIsBot: false,
    author: { id: sender, isBot: false },
    content: text,
    messageId: id,
    timestamp: "2026-01-01T00:00:00Z",
    attachments: options.attachments,
    msgIdx: options.msgIdx,
    refMsgIdx: options.refMsgIdx,
    replyTarget: { scope: "c2c", targetId: sender, msgId: id },
    raw: { id, content: text, timestamp: "", author: { user_openid: sender } },
  };
}

function group(text: string, options: {
  sender?: string;
  groupId?: string;
  event?: "GROUP_AT_MESSAGE_CREATE" | "GROUP_MESSAGE_CREATE";
  bot?: boolean;
  id?: string;
} = {}): QQBotInboundMessage {
  const sender = options.sender ?? "GROUP-OWNER";
  const groupId = options.groupId ?? "UNLISTED";
  const id = options.id ?? "gin-1";
  return {
    rawEventType: options.event ?? "GROUP_AT_MESSAGE_CREATE",
    kind: "group",
    senderId: sender,
    senderIsBot: options.bot,
    author: { id: sender, isBot: options.bot },
    content: text,
    messageId: id,
    timestamp: "2026-01-01T00:00:00Z",
    groupOpenid: groupId,
    replyTarget: { scope: "group", targetId: groupId, msgId: id },
    raw: { id, content: text, timestamp: "", group_openid: groupId, author: { member_openid: sender, bot: options.bot } },
  };
}

function make(
  fake: FakeQqBot,
  options: Omit<QqPlatformOptions, "botFactory"> = {},
  hangText?: string,
  ownerId: string | null = "C2C-OWNER",
) {
  const commands = new CommandRegistry();
  for (const c of coreCommands()) commands.register(c);
  const received: Received[] = [];
  const cronByMsg = new Map<string, { output: string }>();
  let sdkOptions: QQBotOptions | undefined;
  let releaseHang: (() => void) | undefined;
  let hangPromise: Promise<void> | undefined;
  const inbox = join(dir, "workspace", "inbox");
  const gateway: Gateway = {
    message: async (place, out, text, images, quoted) => {
      received.push({ place, out, text, images, quoted });
      if (text === hangText) {
        hangPromise = new Promise<void>((resolve) => { releaseHang = resolve; });
        await hangPromise;
      }
    },
    answerApproval: async () => true,
    complete: () => [],
    commandList: () => [],
    models: async () => [{ id: "openai", name: "OpenAI", custom: false, models: [{ id: "gpt-5", ref: "openai/gpt-5" }] }],
    status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
  };
  const plat = new QqPlatform(
    {
      appId: "APP1",
      appSecretEnv: "QQ_APP_SECRET",
      appSecret: "TEST-SECRET-DO-NOT-LOG",
      ...(ownerId !== null ? { ownerId } : {}),
      groupOwnerIds: ["GROUP-OWNER"],
      groups: ["LISTED"],
      homeChannel: "dm",
    },
    { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
    commands,
    inbox,
    { byMessageId: (id) => cronByMsg.get(id) },
    {
      ...options,
      now: options.now ?? (() => MESSAGE_TIME_MS),
      botFactory: (o) => { sdkOptions = o; return fake; },
    },
  );
  return { fake, plat, gateway, inbox, received, cronByMsg, sdkOptions: () => sdkOptions, releaseHang: () => releaseHang?.(), hang: () => hangPromise };
}

async function started(fake = new FakeQqBot(), options: Omit<QqPlatformOptions, "botFactory"> = {}, hangText?: string) {
  const h = make(fake, options, hangText);
  running = h.plat;
  await h.plat.start(h.gateway);
  return h;
}

const waitFor = async (condition: () => boolean, ms = 500) => {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() >= end) throw new Error("timed out waiting for QQ adapter state");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

describe("QqPlatform", () => {
  test("starts only after READY, uses group+C2C intents, exposes home and stops the blocking SDK run", async () => {
    const h = await started();
    expect(h.fake.startCalls).toBe(1);
    expect(h.sdkOptions()?.intents).toBe(1 << 25);
    expect(h.sdkOptions()?.tokenPrefetch).toBe("sync");
    expect(await h.plat.homePlace()).toBe("qq:dm-C2C-OWNER");
    await h.plat.stop();
    expect(h.fake.stopCalls).toBeGreaterThan(0);
  });

  test("startup reports SDK failure and a missing READY times out and shuts down", async () => {
    const failed = make(new FakeQqBot(true, new Error("invalid credentials")));
    running = failed.plat;
    await expect(failed.plat.start(failed.gateway)).rejects.toThrow("invalid credentials");
    expect(failed.fake.stopCalls).toBeGreaterThan(0);
    running = null;

    const timed = make(new FakeQqBot(false), { connectTimeoutMs: 5 });
    running = timed.plat;
    await expect(timed.plat.start(timed.gateway)).rejects.toThrow("timed out waiting for READY");
    expect(timed.fake.stopCalls).toBeGreaterThan(0);
    running = null;
  });

  test("ignoring stop cannot hold startup; an old run rejects harmlessly after a successful restart", async () => {
    const fake = new FakeQqBot(false);
    fake.ignoreStop = true;
    const h = make(fake, { connectTimeoutMs: 5, botStopTimeoutMs: 5 });
    running = h.plat;
    const began = Date.now();
    await expect(h.plat.start(h.gateway)).rejects.toThrow("timed out waiting for READY");
    expect(Date.now() - began).toBeLessThan(150);
    expect(fake.handlerCount).toBe(0);

    fake.autoReady = true;
    await h.plat.start(h.gateway);
    expect(fake.startCalls).toBe(2);
    expect(fake.handlerCount).toBe(4);
    const lines: string[] = [];
    log.setSink((_level, line) => lines.push(line));
    try {
      fake.rejectRun(0, new Error("late transport failure"));
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(lines.some((line) => line.includes("late transport failure"))).toBe(false);
      await h.plat.post("qq:dm-C2C-OWNER", "still working");
      expect(h.fake.texts.at(-1)?.content).toBe("still working");
    } finally {
      log.setSink(undefined);
    }
    fake.ignoreStop = false;
    await h.plat.stop();
    expect(fake.handlerCount).toBe(0);
    running = null;
  });

  test("routes direct and group identities independently and applies full-group rules", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("ordinary owner text"));
    await h.plat.handleMessage(c2c("not the direct owner", { sender: "GROUP-OWNER", id: "in-2" }));
    await h.plat.handleMessage(group("<@!APP1> group hello", { id: "gin-at" }));
    await h.plat.handleMessage(group("full unlisted", { event: "GROUP_MESSAGE_CREATE", id: "gin-full" }));
    await h.plat.handleMessage(group("full listed", { event: "GROUP_MESSAGE_CREATE", groupId: "LISTED", id: "gin-listed" }));
    await h.plat.handleMessage(group("/stop", { event: "GROUP_MESSAGE_CREATE", id: "gin-command" }));
    await h.plat.handleMessage(group("<@!APP1> bot echo", { bot: true, id: "gin-bot" }));

    expect(h.received.map((r) => r.text)).toEqual(["ordinary owner text", "group hello", "full listed", "/stop"]);
    expect(h.received[0]!.place).toEqual({ platform: "qq", key: "dm-C2C-OWNER", title: "DM" });
    expect(h.received[1]!.place).toEqual({ platform: "qq", key: "group-UNLISTED", title: "Group UNLISTED" });
  });

  test("ignored non-owner IDs are exposed once per sender without allowing the message", async () => {
    const h = await started();
    const lines: string[] = [];
    log.setSink((_level, line) => lines.push(line));
    try {
      await h.plat.handleMessage(group("first", { sender: "NEW-MEMBER", groupId: "NEW-GROUP", id: "n1" }));
      await h.plat.handleMessage(group("duplicate", { sender: "NEW-MEMBER", groupId: "NEW-GROUP", id: "n2" }));
    } finally {
      log.setSink(undefined);
    }
    const diagnostics = lines.filter((line) => line.includes("NEW-MEMBER"));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toContain("member_openid=NEW-MEMBER");
    expect(diagnostics[0]).toContain("group_openid=NEW-GROUP");
    expect(h.received).toHaveLength(0);
  });

  test("duplicate deliveries are discarded before attachment downloads or gateway calls", async () => {
    let downloads = 0;
    const fetcher = (async () => {
      downloads++;
      return new Response("file", { headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;
    const h = await started(new FakeQqBot(), { fetch: fetcher });
    const msg = c2c("inspect", {
      id: "dedup-id",
      msgIdx: "9",
      attachments: [{ content_type: "text/plain", url: "https://multimedia.nt.qq.com.cn/file", filename: "a.txt", size: 4 }],
    });
    await h.plat.handleMessage(msg);
    await h.plat.handleMessage(msg);
    expect(downloads).toBe(1);
    expect(h.received).toHaveLength(1);
  });

  test("current inbound replies are passive while post, cron and cross-place output have no stale msgId", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("hello", { id: "current-inbound" }));
    const out = h.received[0]!.out;
    await out.reply("passive response");
    expect(h.fake.texts[0]!.target).toEqual({ scope: "c2c", targetId: "C2C-OWNER", msgId: "current-inbound" });

    const ids = await h.plat.post("qq:dm-C2C-OWNER", "cron output");
    expect(ids).toEqual(["out-2", "ref-out-2"]);
    expect(h.fake.texts[1]!.target).toEqual({ scope: "c2c", targetId: "C2C-OWNER" });

    const cross = h.plat.outgoing("qq:group-ANOTHER-GROUP")!;
    await cross.reply("cross-place");
    expect(h.fake.texts[2]!.target).toEqual({ scope: "group", targetId: "ANOTHER-GROUP" });
    expect(h.plat.outgoing("qq:group-")).toBeUndefined();
    expect(h.plat.outgoing("slack:dm-C2C-OWNER")).toBeUndefined();
    await expect(h.plat.post("bad-place", "ignored")).resolves.toEqual([]);
  });

  test("concurrent sends reserve exactly four passive replies and never drop later output", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("start", { id: "quota-source" }));
    const out = h.received[0]!.out;
    await Promise.all([1, 2, 3, 4, 5, 6].map((n) => out.reply(`reply ${n}`)));
    expect(h.fake.texts).toHaveLength(6);
    expect(h.fake.texts.slice(0, 4).every((m) => m.target.msgId === "quota-source")).toBe(true);
    expect(h.fake.texts.slice(4).map((m) => m.target)).toEqual([
      { scope: "c2c", targetId: "C2C-OWNER" },
      { scope: "c2c", targetId: "C2C-OWNER" },
    ]);
  });

  test("typing, attach, plan.file and every approval message share the inbound reply budget", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("first", { id: "mixed-source" }));
    const out = h.received[0]!.out;
    await out.reply("one");
    await out.typing();
    const file = join(dir, "budget.txt");
    writeFileSync(file, "budget");
    await out.attach(file);
    const approval = await out.approval({
      id: "budget-approval",
      tool: "bash",
      detail: "echo one",
      fullDetail: "full detail",
      reasons: ["test"],
      alwaysRules: [],
      choices: ["once", "deny"],
    });
    await approval.settle("Allowed once.");
    expect(h.fake.typing[0]!.msgId).toBe("mixed-source");
    expect(h.fake.media[0]!.target.msgId).toBe("mixed-source");
    expect(h.fake.texts.map((m) => m.target.msgId)).toEqual([
      "mixed-source", // one
      "mixed-source", // full detail, fourth reservation
      undefined,      // approval prompt is fifth
      undefined,      // settlement remains proactive
    ]);

    await h.plat.handleMessage(c2c("second", { id: "file-source" }));
    const second = h.received[1]!.out;
    await second.reply("a");
    await second.reply("b");
    await second.reply("c");
    await second.reply("z".repeat(9000));
    expect(h.fake.texts.at(-1)!.target.msgId).toBe("file-source");
    expect(h.fake.media.at(-1)!.fileName).toBe("reply.md");
    expect(h.fake.media.at(-1)!.target).toEqual({ scope: "c2c", targetId: "C2C-OWNER" });
  });

  test("passive replies expire after 60 minutes while delayed sends still arrive proactively", async () => {
    let now = MESSAGE_TIME_MS;
    const h = await started(new FakeQqBot(), { now: () => now });
    await h.plat.handleMessage(c2c("start", { id: "expiring-source" }));
    const out = h.received[0]!.out;
    await out.reply("immediate");
    now += 60 * 60_000;
    await out.reply("delayed");
    await out.typing();
    expect(h.fake.texts.map((m) => m.target)).toEqual([
      { scope: "c2c", targetId: "C2C-OWNER", msgId: "expiring-source" },
      { scope: "c2c", targetId: "C2C-OWNER" },
    ]);
    expect(h.fake.typing).toHaveLength(0);
  });

  test("without owner_id the bot connects, answers no one, logs the sender's openid and has no DM home", async () => {
    const h = make(new FakeQqBot(), {}, undefined, null);
    running = h.plat;
    const lines: string[] = [];
    log.setSink((_level, line) => lines.push(line));
    try {
      await h.plat.start(h.gateway);
      await h.plat.handleMessage(c2c("hello", { id: "who-am-i" }));
    } finally {
      log.setSink(undefined);
    }
    expect(h.received).toHaveLength(0);
    expect(h.fake.texts).toHaveLength(0);
    expect(lines.some((m) => m.includes("WARN") && m.includes("platforms.qq.owner_id is not set"))).toBe(true);
    expect(lines.some((m) => m.includes("user_openid=C2C-OWNER"))).toBe(true);
    expect(await h.plat.homePlace()).toBeUndefined();
  });

  test("typing is sent once per inbound message as a passive reply and leaves the rest of the budget to replies", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("long run", { id: "typing-source" }));
    const out = h.received[0]!.out;
    // The router calls typing every 8 seconds for as long as the run lasts.
    for (let i = 0; i < 6; i++) await out.typing();
    expect(h.fake.typing).toEqual([{ scope: "c2c", targetId: "C2C-OWNER", msgId: "typing-source" }]);
    expect(h.fake.typingSeconds).toEqual([60]);
    await out.reply("a");
    await out.reply("b");
    await out.reply("c");
    expect(h.fake.texts.every((m) => m.target.msgId === "typing-source")).toBe(true);
  });

  test("C2C text goes out as QQ markdown, passive or proactive, while group text stays plain", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("hi", { id: "md-source" }));
    await h.received[0]!.out.reply("**bold**");
    await h.plat.post("qq:dm-C2C-OWNER", "# cron");
    await h.plat.handleMessage(group("<@!APP1> hi", { id: "group-md" }));
    await h.received[1]!.out.reply("**group**");
    expect(h.fake.texts).toEqual([
      { target: { scope: "c2c", targetId: "C2C-OWNER", msgId: "md-source" }, content: "**bold**", markdown: true },
      { target: { scope: "c2c", targetId: "C2C-OWNER" }, content: "# cron", markdown: true },
      { target: { scope: "group", targetId: "UNLISTED", msgId: "group-md" }, content: "**group**" },
    ]);
  });

  test("C2C approval prompts and their settlement are markdown", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("run", { id: "md-approval" }));
    const approval = await h.received[0]!.out.approval({
      id: "a1", tool: "bash", detail: "rm -rf x", reasons: ["deletes"], alwaysRules: [], choices: ["once", "deny"],
    });
    await approval.settle("Denied.");
    expect(h.fake.texts.map((m) => m.markdown)).toEqual([true, true]);
  });

  test("typing never falls back to a proactive send", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("busy", { id: "busy-source" }));
    const out = h.received[0]!.out;
    for (const n of [1, 2, 3, 4]) await out.reply(`reply ${n}`);
    await out.typing();
    await h.plat.outgoing("qq:dm-C2C-OWNER")!.typing();
    expect(h.fake.typing).toHaveLength(0);
  });

  test("QQ refMsgIdx attributes replies to the output returned by proactive post", async () => {
    const h = await started();
    const ids = await h.plat.post("qq:dm-C2C-OWNER", "cron result");
    h.cronByMsg.set(ids[1]!, { output: "cron result" });
    await h.plat.handleMessage(c2c("follow up", { id: "reply-to-cron", refMsgIdx: "ref-out-1" }));
    expect(h.received[0]!.quoted).toBe("cron result");
  });

  test("text replies are chunked without empty sends and long overflow is attached as reply.md", async () => {
    const h = await started();
    const out = h.plat.outgoing("qq:dm-C2C-OWNER")!;
    await expect(h.plat.post("qq:dm-C2C-OWNER", " \n")).resolves.toEqual([]);
    expect(h.fake.texts).toHaveLength(0);
    await out.reply("x".repeat(4500));
    expect(h.fake.texts).toHaveLength(3);
    expect(h.fake.texts.every((m) => m.content.length > 0 && m.content.length <= 2000)).toBe(true);

    h.fake.texts.length = 0;
    await out.reply("y".repeat(9000));
    expect(h.fake.texts).toHaveLength(1);
    expect(h.fake.texts[0]!.content).toContain("full reply attached");
    expect(h.fake.media.at(-1)?.fileName).toBe("reply.md");
  });

  test("ingests inline images, saves files and oversized images, transcribes WAV voices and blocks unsafe URLs", async () => {
    const requested: string[] = [];
    const transcribed: { name: string; mimeType?: string }[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.includes("image")) return new Response(PNG_MAGIC, { headers: { "content-type": "image/png" } });
      if (url.includes("voice")) return new Response("WAV", { headers: { "content-type": "audio/wav" } });
      return new Response("DATA", { headers: { "content-type": "text/plain" } });
    }) as typeof fetch;
    const h = await started(new FakeQqBot(), {
      fetch: fetcher,
      transcribe: async (audio) => {
        transcribed.push({ name: audio.name, mimeType: audio.mimeType });
        return "spoken words";
      },
    });
    await h.plat.handleMessage(c2c("inspect attachments", {
      attachments: [
        { content_type: "image/png", url: "https://multimedia.nt.qq.com.cn/image", filename: "small.png", size: 3 },
        { content_type: "image/png", url: "https://multimedia.nt.qq.com.cn/image-large", filename: "large.png", size: 20 * 1024 * 1024 + 1 },
        { content_type: "text/plain", url: "https://multimedia.nt.qq.com.cn/document", filename: "notes.txt", size: 4 },
        { content_type: "voice", url: "https://multimedia.nt.qq.com.cn/silk", voice_wav_url: "https://multimedia.nt.qq.com.cn/voice", filename: "voice.wav" },
      ],
    }));
    expect(h.received).toHaveLength(1);
    expect(h.received[0]!.images).toEqual([{ type: "image", data: PNG_MAGIC.toString("base64"), mimeType: "image/png" }]);
    expect(h.received[0]!.text).toContain("spoken words");
    expect(readdirSync(h.inbox)).toHaveLength(3);
    expect(transcribed).toEqual([{ name: "voice.wav", mimeType: "audio/wav" }]);
    expect(requested.some((url) => url.endsWith("/voice"))).toBe(true);
    expect(requested.some((url) => url.endsWith("/silk"))).toBe(false);

    const before = requested.length;
    await h.plat.handleMessage(c2c("unsafe", {
      id: "unsafe-attachment",
      attachments: [{ content_type: "text/plain", url: "https://qq.com.evil.example/steal", filename: "bad.txt" }],
    }));
    expect(requested).toHaveLength(before);
    expect(h.received[1]!.text).toContain("unsafe or invalid QQ attachment URL");
  });

  test("download caps stop lying streams and headers; sniffing rejects HTML and fake images but saves real files", async () => {
    const requested: string[] = [];
    let advertisedCancelled = false;
    const first = new TextEncoder().encode("1".repeat(32));
    const second = new TextEncoder().encode("2".repeat(33));
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith("/stream")) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(first);
            controller.enqueue(second);
            controller.close();
          },
        }), { headers: { "content-length": "2", "content-type": "text/plain" } });
      }
      if (url.endsWith("/header")) {
        return new Response(new ReadableStream<Uint8Array>({
          // If implementation buffers before checking Content-Length, this response never completes.
          pull() {},
          cancel() { advertisedCancelled = true; },
        }), { headers: { "content-length": "65", "content-type": "text/plain" } });
      }
      if (url.endsWith("/html")) return new Response("  <!DOCTYPE html><html>denied</html>", { headers: { "content-type": "application/octet-stream" } });
      if (url.endsWith("/json-image")) return new Response('{"ok":true}', { headers: { "content-type": "image/png" } });
      if (url.endsWith("/real-json")) return new Response('{"ok":true}', { headers: { "content-type": "application/json" } });
      throw new Error(`unexpected attachment fetch: ${url}`);
    }) as typeof fetch;
    const h = await started(new FakeQqBot(), { fetch: fetcher, attachmentLimitBytes: 64 });
    await h.plat.handleMessage(c2c("bounded downloads", {
      attachments: [
        { content_type: "text/plain", url: "https://multimedia.nt.qq.com.cn/stream", filename: "stream.txt", size: 2 },
        { content_type: "text/plain", url: "https://multimedia.nt.qq.com.cn/header", filename: "header.txt" },
        { content_type: "application/octet-stream", url: "https://multimedia.nt.qq.com.cn/html", filename: "html.bin" },
        { content_type: "image/png", url: "https://multimedia.nt.qq.com.cn/json-image", filename: "fake.png" },
        { content_type: "application/json", url: "https://multimedia.nt.qq.com.cn/real-json", filename: "real.json" },
        { content_type: "text/plain", url: "https://multimedia.nt.qq.com.cn/declared", filename: "declared.txt", size: 65 },
      ],
    }));
    expect(h.received).toHaveLength(1);
    expect(h.received[0]!.images).toBeUndefined();
    expect(h.received[0]!.text).toContain("stream.txt");
    expect(h.received[0]!.text).toContain("html.bin");
    expect(h.received[0]!.text).toContain("fake.png");
    expect(h.received[0]!.text).toContain("over QQ's attachment download limit");
    expect(requested).not.toContain("https://multimedia.nt.qq.com.cn/declared");
    expect(advertisedCancelled).toBe(true);
    expect(readdirSync(h.inbox)).toHaveLength(1);
    expect(readdirSync(h.inbox)[0]).toContain("real.json");
  });

  test("outbound media, C2C typing, quiet progress and send_file cover the outgoing surface", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("hello"));
    const out = h.received[0]!.out;
    await out.typing();
    await out.progress("working");
    await out.ack("queued");
    await out.finishProgress(true);
    expect(h.fake.typing[0]!.msgId).toBe("in-1");
    expect(h.fake.texts).toHaveLength(0);

    const file = join(dir, "photo.png");
    writeFileSync(file, "PNG");
    await out.attach(file, "caption");
    expect(h.fake.media.at(-1)?.fileType).toBe(MediaFileType.IMAGE);
    expect(h.fake.media.at(-1)?.localPath).toBe(file);
    expect(h.fake.media.at(-1)?.content).toBe("caption");
    expect(h.plat.messageTools(h.received[0]!.place, out).map((t) => t.name)).toEqual(["send_file"]);

    await h.plat.handleMessage(group("<@!APP1> group", { id: "group-typing" }));
    await h.received[1]!.out.typing();
    expect(h.fake.typing).toHaveLength(1);
  });

  test("approval uses safe text commands and settle reports the outcome without interactive intents", async () => {
    const h = await started();
    await h.plat.handleMessage(c2c("run"));
    const approval = await h.received[0]!.out.approval({
      id: "approval-1",
      tool: "bash",
      detail: "echo hello",
      fullDetail: "complete command output",
      reasons: ["needs permission"],
      alwaysRules: ["Bash(echo*)"],
      choices: ["once", "always", "deny"],
    });
    expect(h.fake.texts.at(-1)!.content).toContain("Approval needed");
    expect(h.fake.texts.at(-1)!.content).toContain("/approval");
    expect(h.fake.texts.at(-1)!.content).not.toContain("Buttons");
    await approval.settle("Allowed once by owner.");
    expect(h.fake.texts.at(-1)!.content).toContain("Allowed once by owner.");
    expect(h.sdkOptions()?.intents).toBe(1 << 25);
  });

  test("gone places return [] but other QQ API failures stay reportable", async () => {
    const h = await started();
    h.fake.sendError = new ApiError("gone", 404, "/v2/users/x/messages");
    await expect(h.plat.post("qq:dm-GONE", "notice")).resolves.toEqual([]);
    h.fake.sendError = new Error("HTTP 503");
    await expect(h.plat.post("qq:dm-C2C-OWNER", "notice")).rejects.toThrow("HTTP 503");
  });

  test("stop bounds an in-flight gateway handler that never finishes", async () => {
    const h = await started(new FakeQqBot(), { stopDrainTimeoutMs: 5 }, "hang");
    await h.fake.emitMessage(c2c("hang"));
    await waitFor(() => h.received.length === 1);
    const outcome = await Promise.race([
      h.plat.stop().then(() => "stopped"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), 150)),
    ]);
    expect(outcome).toBe("stopped");
    h.releaseHang();
    await h.hang();
  });
});
