import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry, coreCommands } from "../../../src/gateway/commands.ts";
import type { Gateway, Outgoing, Place } from "../../../src/gateway/platform.ts";
import { TelegramClient } from "../../../src/platforms/telegram/api.ts";
import { TelegramPlatform } from "../../../src/platforms/telegram/platform.ts";
import { readTelegramState } from "../../../src/platforms/telegram/state.ts";

let dir: string;
let server: ReturnType<typeof Bun.serve> | null = null;
/** The platform a test started through `harness()`; stopped before the fake API goes away. */
let running: TelegramPlatform | null = null;

interface ApiCall {
  method: string;
  body: Record<string, unknown>;
}

function startFakeTelegramApi() {
  const calls: ApiCall[] = [];
  let nextMsgId = 100;
  let rejectHtmlOnce = false;
  let fail403Once = false;
  let rateLimitOnce = false;
  const updateQueue: Record<string, unknown>[][] = [];
  let notifyUpdates: (() => void) | null = null;
  const files = new Map<string, Buffer>([["photos/p1.jpg", Buffer.from("JPEGDATA")], ["docs/a.txt", Buffer.from("DOCDATA")]]);

  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/file/botTOKEN/")) {
        const path = url.pathname.slice("/file/botTOKEN/".length);
        const data = files.get(path);
        if (!data) return new Response("not found", { status: 404 });
        return new Response(new Uint8Array(data));
      }
      const method = url.pathname.replace(/^\/botTOKEN\//, "");
      const ct = req.headers.get("content-type") ?? "";
      let body: Record<string, unknown> = {};
      if (ct.includes("application/json")) {
        body = (await req.json()) as Record<string, unknown>;
      } else if (ct.includes("multipart/form-data")) {
        const form = await req.formData();
        for (const [k, raw] of form.entries()) {
          const v: unknown = raw;
          body[k] = v instanceof Blob
            ? { filename: "name" in v ? String((v as File).name) : k, size: v.size, text: await v.text() }
            : v;
        }
      }
      calls.push({ method, body });

      if (rateLimitOnce && method === "sendMessage") {
        rateLimitOnce = false;
        return Response.json({ ok: false, error_code: 429, description: "Too Many Requests", parameters: { retry_after: 0 } }, { status: 429 });
      }
      if (fail403Once && method === "sendMessage") {
        fail403Once = false;
        return Response.json({ ok: false, error_code: 403, description: "Forbidden: bot can't initiate conversation with a user" }, { status: 403 });
      }
      if (rejectHtmlOnce && method === "sendMessage" && body.parse_mode === "HTML") {
        rejectHtmlOnce = false;
        return Response.json({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, { status: 400 });
      }

      switch (method) {
        case "getMe":
          return Response.json({ ok: true, result: { id: 999, is_bot: true, username: "rho_bot", first_name: "rho" } });
        case "deleteWebhook":
        case "setMyCommands":
        case "sendChatAction":
        case "setMessageReaction":
        case "deleteMessage":
        case "answerCallbackQuery":
          return Response.json({ ok: true, result: true });
        case "getUpdates":
          if (updateQueue.length === 0) {
            await new Promise<void>((r) => {
              const t = setTimeout(() => { notifyUpdates = null; r(); }, 30);
              notifyUpdates = () => { clearTimeout(t); notifyUpdates = null; r(); };
            });
          }
          return Response.json({ ok: true, result: updateQueue.shift() ?? [] });
        case "sendMessage":
        case "sendPhoto":
        case "sendDocument":
        case "sendVoice":
          return Response.json({
            ok: true,
            result: { message_id: ++nextMsgId, chat: { id: Number(body.chat_id), type: "private" } },
          });
        case "editMessageText":
          return Response.json({ ok: true, result: true });
        case "getFile": {
          const fid = String(body.file_id);
          const fp = fid === "photo1" ? "photos/p1.jpg" : "docs/a.txt";
          return Response.json({ ok: true, result: { file_id: fid, file_path: fp } });
        }
        default:
          return Response.json({ ok: false, error_code: 404, description: `unknown method ${method}` }, { status: 404 });
      }
    },
  });

  return {
    server: srv,
    apiRoot: srv.url.toString().replace(/\/$/, ""),
    calls,
    setRejectHtmlOnce: () => { rejectHtmlOnce = true; },
    setFail403Once: () => { fail403Once = true; },
    setRateLimitOnce: () => { rateLimitOnce = true; },
    pushUpdates: (batch: Record<string, unknown>[]) => {
      updateQueue.push(batch);
      notifyUpdates?.();
    },
  };
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-tg-")); });
afterEach(async () => {
  await running?.stop();
  running = null;
  server?.stop(true);
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

type Received = { place: Place; text: string; images?: unknown[]; quoted?: string; out: Outgoing };

/** A started TelegramPlatform against the fake Bot API, with a recording gateway. */
async function harness(extraOpts: { transcribe?: (a: { bytes: Uint8Array; name: string; mimeType?: string }) => Promise<string> } = {}) {
  const fake = startFakeTelegramApi();
  server = fake.server;
  const commands = new CommandRegistry();
  for (const c of coreCommands()) commands.register(c);
  const inbox = join(dir, "workspace", "inbox");
  const received: Received[] = [];
  const finished: boolean[] = [];
  const answeredApprovals: { id: string; choice: string }[] = [];
  const gateway: Gateway = {
    message: async (place, out, text, images, quoted) => {
      const finish = out.finishProgress;
      out.finishProgress = async (ok) => { finished.push(ok); await finish(ok); };
      received.push({ place, text, images, quoted, out });
      if (text.startsWith("/model ")) await out.reply(`Switched to ${text.slice(7)}`);
    },
    answerApproval: async (id, choice) => {
      answeredApprovals.push({ id, choice });
      return true;
    },
    complete: () => [],
    commandList: () => [],
    models: async () => [{ id: "openai", name: "OpenAI", custom: false, models: [{ id: "gpt-5", ref: "openai/gpt-5" }] }],
    status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
  };
  const cronByMsg = new Map<string, { output: string }>();
  const plat = new TelegramPlatform(
    { tokenEnv: "TELEGRAM_BOT_TOKEN", token: "TOKEN", ownerId: "100", chats: ["-200"], homeChannel: "dm" },
    { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
    commands,
    inbox,
    { byMessageId: (id) => cronByMsg.get(id) },
    { apiRoot: fake.apiRoot, pollTimeoutSec: 1, typingRefreshMs: 5000, ...extraOpts },
  );
  await plat.start(gateway);
  running = plat;
  let nextUpdate = 1000;
  /** Delivers one private-chat message from the owner and returns what the gateway got. */
  const dm = async (text: string, extra: Record<string, unknown> = {}): Promise<Received> => {
    const before = received.length;
    const id = nextUpdate++;
    await plat.handleUpdate({ update_id: id, message: { message_id: id, from: { id: 100, is_bot: false }, chat: { id: 100, type: "private" }, text, ...extra } });
    expect(received.length).toBe(before + 1);
    return received.at(-1)!;
  };
  return { fake, plat, commands, received, finished, answeredApprovals, cronByMsg, dm };
}

const sent = (fake: ReturnType<typeof startFakeTelegramApi>, method: string) => fake.calls.filter((c) => c.method === method);

describe("TelegramPlatform", () => {
  test("start clears any webhook, registers commands for both scopes, and the dm home channel is the owner's chat", async () => {
    const { fake, plat } = await harness();
    expect(fake.calls.some((c) => c.method === "getMe")).toBe(true);
    expect(fake.calls.some((c) => c.method === "deleteWebhook")).toBe(true);
    expect(sent(fake, "setMyCommands")).toHaveLength(2);
    expect(await plat.homePlace()).toBe("telegram:dm-100");
  });

  test("a forum topic is its own place, named from its creation; photos are images, files go to the inbox, oversized ones are reported", async () => {
    const { plat, received } = await harness();
    const topic = { from: { id: 100, is_bot: false }, chat: { id: -200, type: "supergroup" as const, title: "Work", is_forum: true }, message_thread_id: 55, is_topic_message: true };
    await plat.handleUpdate({ update_id: 1, message: { message_id: 10, ...topic, forum_topic_created: { name: "Releases" } } });
    expect(received).toHaveLength(0);
    await plat.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11, ...topic, caption: "check this",
        photo: [{ file_id: "photo1", width: 800, height: 600, file_size: 100 }],
        document: { file_id: "doc1", file_name: "notes.txt", mime_type: "text/plain", file_size: 7 },
        video: { file_id: "vid1", file_name: "huge.mp4", mime_type: "video/mp4", file_size: 25 * 1024 * 1024 },
      },
    });
    expect(received).toHaveLength(1);
    expect(received[0]!.place).toEqual({ platform: "telegram", key: "topic--200/55", title: "Work › Releases" });
    expect(received[0]!.images).toHaveLength(1);
    expect(received[0]!.text).toContain("check this");
    expect(received[0]!.text).toContain("[Attachment saved:");
    expect(received[0]!.text).toContain("over Telegram's bot download limit");
    expect(received[0]!.out.secret).toBeUndefined(); // no masked input on Telegram (Q13)
  });

  test("an HTML parse error is re-sent as plain text, and a 429 is retried after retry_after", async () => {
    const { fake, dm } = await harness();
    const { out } = await dm("hi");
    fake.setRejectHtmlOnce();
    await out.reply("**hello**");
    const [html, plain] = sent(fake, "sendMessage").slice(-2);
    expect(html!.body.parse_mode).toBe("HTML");
    expect(plain!.body.parse_mode).toBeUndefined();
    expect(plain!.body.text).toBe("**hello**");
    fake.setRateLimitOnce();
    await out.reply("after 429");
    expect(fake.calls.at(-1)!.body.text).toBe("after 429");
  });

  test("a reply into a forum topic carries its message_thread_id", async () => {
    const { fake, plat, received } = await harness();
    await plat.handleUpdate({
      update_id: 3,
      message: { message_id: 12, from: { id: 100, is_bot: false }, chat: { id: -200, type: "supergroup", title: "Work", is_forum: true }, message_thread_id: 55, is_topic_message: true, text: "hi" },
    });
    await received[0]!.out.reply("in the topic");
    expect(sent(fake, "sendMessage").at(-1)!.body.message_thread_id).toBe(55);
  });

  test("an unrelated command does not reset an active run's progress", async () => {
    const h = await harness();
    h.commands.register({ name: "context", aliases: [], usage: "", description: "Context", run: async () => "context" });
    const active = await h.dm("start");
    await active.out.progress("turn 1");
    await h.dm("/context");
    await active.out.progress("turn 2");
    await active.out.finishProgress(false);
    expect(sent(h.fake, "sendMessage").filter((call) => call.body.text === "turn 2")).toHaveLength(0);
    expect(sent(h.fake, "editMessageText").filter((call) => call.body.text === "turn 2")).toHaveLength(1);
  });

  test("/skill leaves the real run's progress open", async () => {
    const h = await harness();
    h.commands.register({ name: "skill", aliases: [], usage: "<name> [task]", description: "Run a skill", run: async () => {} });
    await h.dm("/skill alpha go");
    expect(h.finished).toEqual([]);
  });

  test("ack reacts 👀 when queued and 🤔 when steered", async () => {
    const { fake, dm } = await harness();
    const { out } = await dm("hi");
    await out.ack("queued");
    await out.ack("steered");
    expect(sent(fake, "setMessageReaction").map((r) => (r.body.reaction as { emoji: string }[])[0]!.emoji)).toEqual(["👀", "🤔"]);
  });

  test("a cron post is identified as <chat>/<message>, and replying to it quotes the output", async () => {
    const { plat, cronByMsg, dm } = await harness();
    const ids = await plat.post("telegram:dm-100", "Cron report");
    expect(ids).toHaveLength(1);
    expect(ids[0]).toMatch(/^100\/\d+$/);
    cronByMsg.set(ids[0]!, { output: "Cron report" });
    const msgNum = Number(ids[0]!.split("/")[1]);
    const r = await dm("explain that", { reply_to_message: { message_id: msgNum, from: { id: 999, is_bot: true }, chat: { id: 100, type: "private" } } });
    expect(r.quoted).toBe("Cron report");
  });

  test("a 403 on post (the owner never pressed /start) returns no ids instead of throwing", async () => {
    const { fake, plat } = await harness();
    fake.setFail403Once();
    expect(await plat.post("telegram:dm-100", "hello")).toEqual([]);
  });

  test("approval buttons: someone else's press is refused; the owner's answers and settle removes the keyboard", async () => {
    const { fake, plat, answeredApprovals, dm } = await harness();
    const { out } = await dm("hi");
    const handle = await out.approval({ id: "ap1", tool: "bash", detail: "ls", reasons: ["test"], alwaysRules: ["Bash(ls)"], choices: ["once", "deny"] });
    await plat.handleUpdate({ update_id: 4, callback_query: { id: "cq-other", from: { id: 202, is_bot: false }, data: "ap:ap1:once" } });
    expect(answeredApprovals).toHaveLength(0);
    expect(sent(fake, "answerCallbackQuery").at(-1)!.body.text).toBe("Not for you.");
    await plat.handleUpdate({ update_id: 5, callback_query: { id: "cq-owner", from: { id: 100, is_bot: false }, data: "ap:ap1:once" } });
    expect(answeredApprovals).toEqual([{ id: "ap1", choice: "once" }]);
    await handle.settle("✅ Allowed once.");
    expect(sent(fake, "editMessageText").at(-1)!.body.reply_markup).toEqual({ inline_keyboard: [] });
  });

  test("a bare /model opens the button picker; provider then model runs /model <ref>", async () => {
    const { fake, plat, received } = await harness();
    await plat.handleUpdate({ update_id: 6, message: { message_id: 13, from: { id: 100, is_bot: false }, chat: { id: 100, type: "private" }, text: "/model" } });
    const pickerMsg = sent(fake, "sendMessage").at(-1)!;
    const provBtn = (pickerMsg.body.reply_markup as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]![0]!.callback_data;
    expect(provBtn).toMatch(/^mp:[0-9a-z]+:prov:0$/);
    const pid = provBtn.split(":")[1]!;
    const msg = { message_id: 500, chat: { id: 100, type: "private" as const } };
    await plat.handleUpdate({ update_id: 7, callback_query: { id: "cq-p", from: { id: 100, is_bot: false }, data: `mp:${pid}:prov:0`, message: msg } });
    await plat.handleUpdate({ update_id: 8, callback_query: { id: "cq-m", from: { id: 100, is_bot: false }, data: `mp:${pid}:model:0`, message: msg } });
    expect(received.at(-1)!.text).toBe("/model openai/gpt-5");
  });

  test("attach sends an image as a photo and anything else as a document", async () => {
    const { fake, dm } = await harness();
    const { out } = await dm("hi");
    const imgFile = join(dir, "chart.png");
    const txtFile = join(dir, "report.txt");
    writeFileSync(imgFile, "PNG");
    writeFileSync(txtFile, "TXT");
    await out.attach(imgFile, "**Chart**");
    await out.attach(txtFile, "Report");
    expect(fake.calls.some((c) => c.method === "sendPhoto")).toBe(true);
    expect(fake.calls.some((c) => c.method === "sendDocument" && (c.body.document as { filename: string }).filename === "report.txt")).toBe(true);
    expect(readFileSync(txtFile, "utf8")).toBe("TXT");
  });

  test("attach of .ogg uses sendVoice", async () => {
    const { fake, dm } = await harness();
    const { out } = await dm("hi");
    const oggFile = join(dir, "speech.ogg");
    writeFileSync(oggFile, "OGG!");
    await out.attach(oggFile);
    expect(fake.calls.some((c) => c.method === "sendVoice" && (c.body.voice as { filename: string }).filename === "speech.ogg")).toBe(true);
    expect(fake.calls.some((c) => c.method === "sendDocument")).toBe(false);
  });

  test("a reply longer than four messages is sent as reply.md", async () => {
    const { fake, dm } = await harness();
    const { out } = await dm("hi");
    await out.reply(Array.from({ length: 6 }, () => "x".repeat(3800)).join("\n"));
    expect((sent(fake, "sendDocument").at(-1)!.body.document as { filename: string }).filename).toBe("reply.md");
  });

  test("polling loop dispatches handlers concurrently so a later callback_query batch unblocks a command awaiting approval", async () => {
    const fake = startFakeTelegramApi();
    server = fake.server;

    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);

    const pending = new Map<string, (choice: string) => void>();
    const commandDone = Promise.withResolvers<string>();
    const gateway: Gateway = {
      message: async (_place, out, text) => {
        if (text !== "/install demo") return;
        const handle = await out.approval({
          id: "ap-live",
          tool: "install",
          detail: "Install demo?",
          reasons: ["Continue installing?"],
          alwaysRules: [],
          choices: ["once", "deny"],
        });
        const choice = await new Promise<string>((resolve) => pending.set("ap-live", resolve));
        await handle.settle(choice === "once" ? "✅ Allowed once." : "❌ Denied.");
        await out.reply(`done:${choice}`);
        commandDone.resolve(choice);
      },
      answerApproval: async (id, choice) => {
        const resolve = pending.get(id);
        if (!resolve) return false;
        pending.delete(id);
        resolve(choice);
        return true;
      },
      complete: () => [],
      commandList: () => [],
      status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
    };

    const plat = new TelegramPlatform(
      { tokenEnv: "TELEGRAM_BOT_TOKEN", token: "TOKEN", ownerId: "100", chats: [] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      undefined,
      { apiRoot: fake.apiRoot, pollTimeoutSec: 1, typingRefreshMs: 5000, stopDrainTimeoutMs: 200 },
    );

    await plat.start(gateway);
    try {
      // Batch 1: command that posts an approval prompt and blocks until answered.
      fake.pushUpdates([{
        update_id: 10,
        message: { message_id: 20, from: { id: 100, is_bot: false }, chat: { id: 100, type: "private" }, text: "/install demo" },
      }]);

      // Wait until the approval prompt is sent and the polling loop has advanced offset to 11.
      for (let i = 0; i < 200; i++) {
        const promptSent = fake.calls.some((c) => c.method === "sendMessage" && Boolean(c.body.reply_markup));
        const nextPolled = fake.calls.some((c) => c.method === "getUpdates" && c.body.offset === 11);
        if (promptSent && nextPolled) break;
        await Bun.sleep(5);
      }
      expect(fake.calls.some((c) => c.method === "sendMessage" && Boolean(c.body.reply_markup))).toBe(true);
      expect(fake.calls.some((c) => c.method === "getUpdates" && c.body.offset === 11)).toBe(true);

      // Batch 2 (later poll): owner clicks Allow once.
      fake.pushUpdates([{
        update_id: 11,
        callback_query: { id: "cq-live", from: { id: 100, is_bot: false }, data: "ap:ap-live:once" },
      }]);

      const outcome = await Promise.race([
        commandDone.promise,
        Bun.sleep(2000).then(() => "TIMED_OUT"),
      ]);
      expect(outcome).toBe("once");
      expect(fake.calls.some((c) => c.method === "sendMessage" && c.body.text === "done:once")).toBe(true);
    } finally {
      await plat.stop();
    }
  });

  test("stop() returns promptly even while an in-flight handler is still waiting", async () => {
    const fake = startFakeTelegramApi();
    server = fake.server;

    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);

    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const gateway: Gateway = {
      message: async () => {
        started.resolve();
        await release.promise;
      },
      answerApproval: async () => false,
      complete: () => [],
      commandList: () => [],
      status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
    };

    const plat = new TelegramPlatform(
      { tokenEnv: "TELEGRAM_BOT_TOKEN", token: "TOKEN", ownerId: "100", chats: [] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      undefined,
      { apiRoot: fake.apiRoot, pollTimeoutSec: 1, typingRefreshMs: 5000, stopDrainTimeoutMs: 120 },
    );

    await plat.start(gateway);
    try {
      fake.pushUpdates([{
        update_id: 1,
        message: { message_id: 1, from: { id: 100, is_bot: false }, chat: { id: 100, type: "private" }, text: "stuck" },
      }]);
      await started.promise;

      const t0 = Date.now();
      await plat.stop();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1000);
    } finally {
      release.resolve();
    }
  });

  test("TelegramClient redacts bot token from thrown errors and rejects unsafe file_path values", async () => {
    const token = "123456:ABC-DEF-SECRET-TOKEN";
    const client = new TelegramClient({ token, apiRoot: "http://127.0.0.1:1" });
    await expect(client.getMe()).rejects.toThrow();
    try {
      await client.getMe();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).not.toContain(token);
      expect(msg).not.toContain(`/bot${token}`);
    }

    // Even a malformed HTTP error message embedding /bot<token> or /file/bot<token> is redacted
    const fakeErrClient = new TelegramClient({
      token,
      fetch: (async () => {
        throw new Error(`Malformed_HTTP_Response fetching "https://api.telegram.org/bot${token}/getUpdates" and https://api.telegram.org/file/bot${token}/a.txt`);
      }) as unknown as typeof fetch,
    });
    let caught = "";
    try {
      await fakeErrClient.getUpdates({ offset: 0, timeout: 1 });
    } catch (e) {
      caught = e instanceof Error ? e.message : String(e);
    }
    expect(caught).toContain("/bot[REDACTED]");
    expect(caught).toContain("/file/bot[REDACTED]");
    expect(caught).not.toContain(token);

    await expect(client.downloadFile("/etc/passwd")).rejects.toThrow(/invalid Telegram file_path/i);
    await expect(client.downloadFile("photos/../../etc/passwd")).rejects.toThrow(/invalid Telegram file_path/i);
  });

  test("persists getUpdates offset under dataDir and resumes from it after restart", async () => {
    const fake = startFakeTelegramApi();
    server = fake.server;
    const dataDir = join(dir, "data");
    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);
    const gateway: Gateway = {
      message: async () => {},
      answerApproval: async () => false,
      complete: () => [],
      commandList: () => [],
      status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
    };

    const opts = { apiRoot: fake.apiRoot, pollTimeoutSec: 1, typingRefreshMs: 5000, stopDrainTimeoutMs: 120, dataDir };
    const p1 = new TelegramPlatform(
      { tokenEnv: "TELEGRAM_BOT_TOKEN", token: "TOKEN", ownerId: "100", chats: [] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      undefined,
      opts,
    );
    await p1.start(gateway);
    fake.pushUpdates([{
      update_id: 41,
      message: { message_id: 1, from: { id: 100, is_bot: false }, chat: { id: 100, type: "private" }, text: "hi" },
    }]);
    for (let i = 0; i < 100; i++) {
      if (readTelegramState(dataDir).offset === 42) break;
      await Bun.sleep(10);
    }
    await p1.stop();
    expect(readTelegramState(dataDir).offset).toBe(42);

    fake.calls.length = 0;
    const p2 = new TelegramPlatform(
      { tokenEnv: "TELEGRAM_BOT_TOKEN", token: "TOKEN", ownerId: "100", chats: [] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      undefined,
      opts,
    );
    await p2.start(gateway);
    for (let i = 0; i < 50; i++) {
      if (fake.calls.some((c) => c.method === "getUpdates")) break;
      await Bun.sleep(10);
    }
    await p2.stop();
    const firstPoll = fake.calls.find((c) => c.method === "getUpdates");
    expect(firstPoll?.body.offset).toBe(42);
  });

  test("voice message is transcribed while audio attachment is only saved", async () => {
    const transcribed: string[] = [];
    const { plat, received } = await harness({
      transcribe: async (a) => {
        transcribed.push(a.name);
        return "voice words";
      },
    });
    await plat.handleUpdate({
      update_id: 50,
      message: {
        message_id: 50,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: "private" },
        voice: { file_id: "v1", mime_type: "audio/ogg", file_size: 7 },
      },
    });
    await plat.handleUpdate({
      update_id: 51,
      message: {
        message_id: 51,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: "private" },
        audio: { file_id: "a1", file_name: "song.mp3", mime_type: "audio/mpeg", file_size: 7 },
      },
    });
    await plat.handleUpdate({
      update_id: 52,
      message: {
        message_id: 52,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: "private" },
        voice: { file_id: "v2", mime_type: "audio/ogg", file_size: 25 * 1024 * 1024 },
      },
    });
    expect(transcribed).toEqual(["voice-50.ogg"]);
    expect(received[0]!.text).toContain("[Attachment saved:");
    expect(received[0]!.text).toContain("[Voice message] voice words");
    expect(received[1]!.text).toContain("[Attachment saved:");
    expect(received[1]!.text).not.toContain("[Voice message]");
    expect(received[2]!.text).toContain("over Telegram's bot download limit");
    expect(received[2]!.text).not.toContain("[Voice message]");
  });
});
