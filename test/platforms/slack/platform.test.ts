import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { CommandRegistry, coreCommands } from "../../../src/gateway/commands.ts";
import type { Gateway, Outgoing, Place } from "../../../src/gateway/platform.ts";
import { SlackClient } from "../../../src/platforms/slack/api.ts";
import { SlackPlatform } from "../../../src/platforms/slack/platform.ts";

let dir: string;
let server: ReturnType<typeof Bun.serve> | null = null;
/** The platform a test started; stopped before the fake server goes away. */
let running: SlackPlatform | null = null;

interface ApiCall {
  method: string;
  body: Record<string, unknown>;
}

function startFakeSlackServer() {
  const calls: ApiCall[] = [];
  const acks: string[] = [];
  const sockets = new Set<ServerWebSocket<unknown>>();
  let nextTs = 1;
  let invalidBlocksOnce = false;
  let notInChannelOnce = false;
  let connections = 0;

  const srv = Bun.serve({
    port: 0,
    async fetch(req, s) {
      const url = new URL(req.url);
      if (url.pathname === "/ws") {
        if (s.upgrade(req)) return;
        return new Response("upgrade failed", { status: 400 });
      }
      if (url.pathname === "/files/private.txt") {
        if (req.headers.get("authorization") !== "Bearer XOXB") return new Response("unauth", { status: 401 });
        return new Response("SECRET_FILE_CONTENT");
      }
      if (url.pathname === "/upload-target") {
        const bytes = await req.arrayBuffer();
        calls.push({ method: "upload_bytes", body: { length: bytes.byteLength } });
        return new Response("OK", { status: 200 });
      }

      const method = url.pathname.replace(/^\/api\//, "");
      const ct = req.headers.get("content-type") ?? "";
      let body: Record<string, unknown> = {};
      if (ct.includes("application/json")) {
        body = (await req.json()) as Record<string, unknown>;
      } else if (ct.includes("application/x-www-form-urlencoded")) {
        const params = new URLSearchParams(await req.text());
        for (const [k, v] of params.entries()) body[k] = v;
      }
      calls.push({ method, body });

      if (invalidBlocksOnce && method === "chat.postMessage" && body.mrkdwn !== false) {
        invalidBlocksOnce = false;
        return Response.json({ ok: false, error: "invalid_blocks" });
      }
      if (notInChannelOnce && method === "chat.postMessage") {
        notInChannelOnce = false;
        return Response.json({ ok: false, error: "not_in_channel" });
      }

      switch (method) {
        case "auth.test":
          return Response.json({ ok: true, user_id: "UBOT", user: "rho", team: "Acme" });
        case "apps.connections.open": {
          connections++;
          const wsUrl = s.url.toString().replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
          return Response.json({ ok: true, url: wsUrl });
        }
        case "conversations.info":
          return Response.json({ ok: true, channel: { id: body.channel, name: "general" } });
        case "conversations.open":
          return Response.json({ ok: true, channel: { id: "DDM1" } });
        case "chat.postMessage":
          return Response.json({ ok: true, ts: `1700.${++nextTs}`, channel: body.channel });
        case "chat.update":
          return Response.json({ ok: true, ts: body.ts, channel: body.channel });
        case "chat.delete":
        case "chat.postEphemeral":
        case "reactions.add":
        case "files.completeUploadExternal":
          return Response.json({ ok: true });
        case "files.getUploadURLExternal":
          return Response.json({
            ok: true,
            file_id: "F999",
            upload_url: `${s.url.toString().replace(/\/$/, "")}/upload-target`,
          });
        default:
          return Response.json({ ok: false, error: `unknown:${method}` });
      }
    },
    websocket: {
      open(ws) {
        sockets.add(ws);
        ws.send(JSON.stringify({ type: "hello" }));
      },
      message(_ws, msg) {
        try {
          const parsed = JSON.parse(String(msg)) as { envelope_id?: string };
          if (parsed.envelope_id) acks.push(parsed.envelope_id);
        } catch { /* ignore */ }
      },
      close(ws) {
        sockets.delete(ws);
      },
    },
  });

  return {
    server: srv,
    apiBase: `${srv.url.toString().replace(/\/$/, "")}/api`,
    fileUrl: `${srv.url.toString().replace(/\/$/, "")}/files/private.txt`,
    calls,
    acks,
    connections: () => connections,
    sendEnvelope: (env: unknown) => {
      for (const ws of sockets) ws.send(JSON.stringify(env));
    },
    setInvalidBlocksOnce: () => { invalidBlocksOnce = true; },
    setNotInChannelOnce: () => { notInChannelOnce = true; },
  };
}

const waitFor = async (cond: () => boolean, ms = 1500) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for condition");
    await new Promise((r) => setTimeout(r, 15));
  }
};

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-slack-")); });
afterEach(async () => {
  await running?.stop();
  running = null;
  server?.stop(true);
  server = null;
  rmSync(dir, { recursive: true, force: true });
});


async function harness() {
  const fake = startFakeSlackServer();
  server = fake.server;
  const commands = new CommandRegistry();
  for (const c of coreCommands()) commands.register(c);
  const inbox = join(dir, "workspace", "inbox");
  const received: { place: Place; text: string; quoted?: string; out: Outgoing }[] = [];
  const finished: boolean[] = [];
  const approvals: { id: string; choice: string }[] = [];
  const gateway: Gateway = {
    message: async (place, out, text, _images, quoted) => {
      const finish = out.finishProgress;
      out.finishProgress = async (ok) => { finished.push(ok); await finish(ok); };
      received.push({ place, text, quoted, out });
    },
    answerApproval: async (id, choice) => {
      approvals.push({ id, choice });
      return true;
    },
    complete: () => [],
    commandList: () => [],
    models: async () => [{ id: "openai", name: "OpenAI", custom: false, models: [{ id: "gpt-5", ref: "openai/gpt-5" }] }],
    status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
  };
  const cronByMsg = new Map<string, { output: string }>();
  const plat = new SlackPlatform(
    { botTokenEnv: "SLACK_BOT_TOKEN", botToken: "XOXB", appTokenEnv: "SLACK_APP_TOKEN", appToken: "XAPP", ownerId: "UOWNER", channels: ["C1"], homeChannel: "dm" },
    { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
    commands,
    inbox,
    { byMessageId: (id) => cronByMsg.get(id) },
    { apiBase: fake.apiBase, backoffBaseMs: 25, backoffMaxMs: 50 },
  );
  await plat.start(gateway);
  running = plat;
  /** Delivers one owner message mentioning rho in C1 and returns what the gateway got. */
  const mention = async (ts = "1700.1", extra: Record<string, unknown> = {}) => {
    const before = received.length;
    fake.sendEnvelope({ envelope_id: `env-${ts}`, type: "events_api", payload: { event: { type: "app_mention", user: "UOWNER", channel: "C1", ts, text: "<@UBOT> hi", ...extra } } });
    await waitFor(() => received.length > before);
    return received.at(-1)!;
  };
  return { fake, plat, commands, received, finished, approvals, cronByMsg, mention };
}

const postMessages = (fake: ReturnType<typeof startFakeSlackServer>) => fake.calls.filter((c) => c.method === "chat.postMessage");

describe("SlackPlatform", () => {
  test("start authenticates and opens Socket Mode; the dm home channel is opened once and cached", async () => {
    const { fake, plat } = await harness();
    expect(fake.calls.some((c) => c.method === "auth.test")).toBe(true);
    expect(fake.calls.some((c) => c.method === "apps.connections.open")).toBe(true);
    expect(await plat.homePlace()).toBe("slack:dm-DDM1");
    expect(await plat.homePlace()).toBe("slack:dm-DDM1");
    expect(fake.calls.filter((c) => c.method === "conversations.open")).toHaveLength(1);
  });

  test("app_mention and message.channels for the same message are both acked and handled once, with its file saved", async () => {
    const { fake, received } = await harness();
    const ev = {
      type: "app_mention", user: "UOWNER", channel: "C1", ts: "1700.99", text: "<@UBOT> inspect file",
      files: [{ id: "F1", name: "data.txt", mimetype: "text/plain", size: 19, url_private_download: fake.fileUrl }],
    };
    fake.sendEnvelope({ envelope_id: "env-1", type: "events_api", payload: { event: ev } });
    fake.sendEnvelope({ envelope_id: "env-2", type: "events_api", payload: { event: { ...ev, type: "message" } } });
    await waitFor(() => fake.acks.includes("env-1") && fake.acks.includes("env-2") && received.length === 1);
    await new Promise((r) => setTimeout(r, 40));
    expect(received).toHaveLength(1);
    expect(received[0]!.place).toEqual({ platform: "slack", key: "channel-C1", title: "#general" });
    expect(received[0]!.text).toContain("inspect file");
    expect(received[0]!.text).toContain("[Attachment saved:");
    expect(received[0]!.out.secret).toBeUndefined();
  });

  test("an unrelated command does not reset an active run's progress", async () => {
    const h = await harness();
    h.commands.register({ name: "context", aliases: [], usage: "", description: "Context", run: async () => "context" });
    const active = await h.mention();
    await active.out.progress("turn 1");
    await h.mention("1700.context", { text: "<@UBOT> /context" });
    await active.out.progress("turn 2");
    await active.out.finishProgress(false);
    expect(postMessages(h.fake).filter((call) => call.body.text === "turn 2")).toHaveLength(0);
    expect(h.fake.calls.filter((call) => call.method === "chat.update" && call.body.text === "turn 2")).toHaveLength(1);
  });

  test("/skill leaves the real run's progress open", async () => {
    const h = await harness();
    h.commands.register({ name: "skill", aliases: [], usage: "<name> [task]", description: "Run a skill", run: async () => {} });
    await h.mention("1700.skill", { text: "<@UBOT> /skill alpha go" });
    expect(h.finished).toEqual([]);
  });

  test("a reply Slack rejects as invalid_blocks is sent again as plain text", async () => {
    const { fake, mention } = await harness();
    const { out } = await mention();
    fake.setInvalidBlocksOnce();
    await out.reply("**hello**");
    const [formatted, plain] = postMessages(fake).slice(-2);
    expect(formatted!.body.text).toBe("*hello*");
    expect(plain!.body.mrkdwn).toBe(false);
    expect(plain!.body.text).toBe("**hello**");
  });

  test("a threaded reply to a cron post is its own place, quotes the output, and is answered in the thread", async () => {
    const { fake, plat, received, cronByMsg } = await harness();
    const cronIds = await plat.post("slack:channel-C1", "Daily digest");
    expect(cronIds).toHaveLength(1);
    const cronTs = cronIds[0]!.split("/")[1]!;
    cronByMsg.set(cronIds[0]!, { output: "Daily digest" });
    fake.sendEnvelope({
      envelope_id: "env-cron", type: "events_api",
      payload: { event: { type: "message", user: "UOWNER", channel: "C1", ts: "1700.200", thread_ts: cronTs, text: "tell me more" } },
    });
    await waitFor(() => received.length === 1);
    expect(received[0]!.place).toEqual({ platform: "slack", key: `thread-C1/${cronTs}`, title: "thread in #general" });
    expect(received[0]!.quoted).toBe("Daily digest");
    await received[0]!.out.reply("Thread reply");
    expect(postMessages(fake).at(-1)!.body.thread_ts).toBe(cronTs);
  });

  test("posting to a channel rho is not in returns no message ids", async () => {
    const { fake, plat } = await harness();
    fake.setNotInChannelOnce();
    expect(await plat.post("slack:channel-C9", "hi")).toEqual([]);
  });

  test("approval buttons: someone else's press gets an ephemeral refusal; the owner's answers and settle clears the buttons", async () => {
    const { fake, approvals, mention } = await harness();
    const { out } = await mention();
    const handle = await out.approval({ id: "ap-1", tool: "bash", detail: "ls", reasons: ["check"], alwaysRules: ["Bash(ls)"], choices: ["once", "deny"] });
    const press = (user: string, envelope_id: string) => fake.sendEnvelope({
      envelope_id, type: "interactive",
      payload: { type: "block_actions", user: { id: user }, channel: { id: "C1" }, actions: [{ action_id: "rho-approval:once", value: "ap-1" }] },
    });
    press("UOTHER", "env-btn-other");
    await waitFor(() => fake.calls.some((c) => c.method === "chat.postEphemeral" && c.body.text === "Not for you."));
    expect(approvals).toHaveLength(0);
    press("UOWNER", "env-btn-owner");
    await waitFor(() => approvals.length === 1);
    expect(approvals).toEqual([{ id: "ap-1", choice: "once" }]);
    await handle.settle("✅ Allowed once.");
    expect(fake.calls.filter((c) => c.method === "chat.update").at(-1)!.body.blocks).toEqual([]);
  });

  test("/rho: a bare model lists models; other text becomes a slash command", async () => {
    const { fake, received } = await harness();
    fake.sendEnvelope({ envelope_id: "env-slash-model", type: "slash_commands", payload: { user_id: "UOWNER", channel_id: "DDM1", channel_name: "directmessage", text: "model" } });
    await waitFor(() => postMessages(fake).some((c) => String(c.body.text).includes("1. `openai/gpt-5`")));
    fake.sendEnvelope({ envelope_id: "env-slash-new", type: "slash_commands", payload: { user_id: "UOWNER", channel_id: "C1", channel_name: "general", text: "new" } });
    await waitFor(() => received.some((r) => r.text === "/new"));
  });

  test("attach uploads through getUploadURLExternal and completeUploadExternal", async () => {
    const { fake, mention } = await harness();
    const { out } = await mention();
    const f = join(dir, "out.txt");
    writeFileSync(f, "hello slack");
    await out.attach(f, "Here is the file");
    expect(fake.calls.some((c) => c.method === "files.getUploadURLExternal")).toBe(true);
    expect(fake.calls.some((c) => c.method === "files.completeUploadExternal")).toBe(true);
  });

  test("a disconnect envelope makes it reconnect", async () => {
    const { fake } = await harness();
    const beforeConn = fake.connections();
    fake.sendEnvelope({ type: "disconnect", reason: "refresh_requested" });
    await waitFor(() => fake.connections() > beforeConn);
  });

  test("SlackClient.downloadFile only sends token to slack.com HTTPS URLs and rejects HTML login responses", async () => {
    let called = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      called++;
      return new Response("<html>Login</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
    }) as unknown as typeof fetch;
    try {
      const client = new SlackClient({ botToken: "XOXB", appToken: "XAPP" });
      await expect(client.downloadFile("http://files.slack.com/a")).rejects.toThrow(/Refusing/);
      await expect(client.downloadFile("https://evil.example.com/a")).rejects.toThrow(/Refusing/);
      await expect(client.downloadFile("https://slack.com.evil.com/a")).rejects.toThrow(/Refusing/);
      expect(called).toBe(0);

      await expect(client.downloadFile("https://files.slack.com/files-pri/T1/a.txt")).rejects.toThrow(/HTML/i);
      expect(called).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("a filtered message event does not dedup the matching app_mention", async () => {
    const { fake, received } = await harness();
    // Non-owner or filtered message on C9 is ignored, must NOT poison deduper for owner's app_mention
    fake.sendEnvelope({
      envelope_id: "env-msg",
      type: "events_api",
      payload: { event: { type: "message", user: "UOTHER", channel: "C9", ts: "1700.555", text: "hey <@UBOT>" } },
    });
    await Bun.sleep(40);
    expect(received).toHaveLength(0);

    fake.sendEnvelope({
      envelope_id: "env-mention",
      type: "events_api",
      payload: { event: { type: "app_mention", user: "UOWNER", channel: "C9", ts: "1700.555", text: "hey <@UBOT>" } },
    });
    await waitFor(() => received.length === 1);
    expect(received[0]!.text).toBe("hey");
  });

  test("stop() returns within bounded timeout when a handler hangs", async () => {
    const fake = startFakeSlackServer();
    server = fake.server;
    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const plat = new SlackPlatform(
      { botTokenEnv: "SLACK_BOT_TOKEN", appTokenEnv: "SLACK_APP_TOKEN", botToken: "XOXB", appToken: "XAPP", ownerId: "UOWNER", channels: [] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      undefined,
      { apiBase: fake.apiBase, stopDrainTimeoutMs: 120 },
    );
    await plat.start({
      message: async () => { started.resolve(); await release.promise; },
      answerApproval: async () => false,
      complete: () => [],
      commandList: () => [],
      status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
    });
    try {
      fake.sendEnvelope({
        envelope_id: "env-hang",
        type: "events_api",
        payload: { event: { type: "app_mention", user: "UOWNER", channel: "C1", ts: "1700.9", text: "<@UBOT> hang" } },
      });
      await started.promise;
      const t0 = Date.now();
      await plat.stop();
      expect(Date.now() - t0).toBeLessThan(1000);
    } finally {
      release.resolve();
    }
  });
});
