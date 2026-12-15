import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ApprovalChoice, ApprovalHandle, ApprovalView } from "../../src/approval/view.ts";
import type { Gateway, Outgoing, Place, StatusView } from "../../src/gateway/platform.ts";
import { CommandRegistry } from "../../src/gateway/commands.ts";
import type { WebConfig } from "../../src/config/load.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import type { RunRecord } from "../../src/store/runs.ts";
import { MediaCache } from "../../src/store/media.ts";
import { WEB_PLACE, WEB_PLACE_ID, WebPlatform } from "../../src/web/platform.ts";
import type { WebServerFrame, WebSessionItem } from "../../src/web/protocol.ts";
import { WebServer } from "../../src/web/server.ts";

class FrameCollector {
  readonly frames: WebServerFrame[] = [];
  private waiters: ((frame: WebServerFrame) => void)[] = [];

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => {
      const frame = JSON.parse(String(ev.data)) as WebServerFrame;
      this.frames.push(frame);
      const next = this.waiters.shift();
      if (next) next(frame);
    });
  }

  async waitFor<T extends WebServerFrame["type"]>(
    type: T,
    pred?: (frame: Extract<WebServerFrame, { type: T }>) => boolean,
  ): Promise<Extract<WebServerFrame, { type: T }>> {
    const existing = this.frames.find(
      (f): f is Extract<WebServerFrame, { type: T }> => f.type === type && (!pred || pred(f as Extract<WebServerFrame, { type: T }>)),
    );
    if (existing) return existing;
    return await new Promise<Extract<WebServerFrame, { type: T }>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for frame ${type}`)), 3000);
      const poll = () => {
        const idx = this.frames.findIndex(
          (f) => f.type === type && (!pred || pred(f as Extract<WebServerFrame, { type: T }>)),
        );
        if (idx >= 0) {
          clearTimeout(timer);
          resolve(this.frames[idx] as Extract<WebServerFrame, { type: T }>);
          return;
        }
        this.waiters.push(() => poll());
      };
      this.waiters.push(() => poll());
    });
  }
}

async function connectWs(url: string): Promise<FrameCollector> {
  const wsUrl = url.replace(/^http:/, "ws:") + "/ws";
  // Bun's WebSocket constructor accepts headers in options; cast avoids DOM-vs-Bun overload noise.
  const ws = new WebSocket(wsUrl, { headers: { Origin: url } } as unknown as string[]);
  const collector = new FrameCollector(ws);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket connect failed")), { once: true });
  });
  return collector;
}

describe("WebPlatform", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function setupHarness() {
    const root = mkdtempSync(join(tmpdir(), "rho-web-platform-"));
    const workspace = join(root, "workspace");
    const inbox = join(workspace, "inbox");
    mkdirSync(workspace, { recursive: true });
    const db = openDb(join(root, "rho.db"));
    const sessions = new WebSessionStore(db);

    const webCfg: WebConfig = {
      enabled: true,
      listen: "127.0.0.1:0",
      hostname: "127.0.0.1",
      port: 0,
      trustedProxies: [],
      trustedLan: [],
      hosts: [],
    };

    const commands = new CommandRegistry();
    commands.register({
      name: "new",
      aliases: [],
      usage: "/new",
      description: "Start new session",
      run: async () => "Started new session.",
    });
    commands.register({
      name: "session",
      aliases: [],
      usage: "/session [load <id>]",
      description: "Session commands",
      run: async (c) => `Loaded ${c.args}`,
    });
    commands.register({
      name: "slow",
      aliases: [],
      usage: "",
      description: "Takes a while",
      started: () => "💬 thinking…",
      run: async () => "slow result",
    });

    const sessionItems: WebSessionItem[] = [
      {
        id: "sess-1",
        short: "s1",
        title: "First",
        where: "attached here",
        wherePlace: "web:main",
        attachedHere: true,
        detached: false,
        running: false,
        turns: 1,
        lastActive: Date.now(),
      },
    ];

    let activeStatus: StatusView = {
      session: { short: "s1", title: "First" },
      model: "anthropic/claude-sonnet-4-5",
      contextTokens: 120,
      contextWindow: 200000,
    };

    const answers: { id: string; choice: ApprovalChoice }[] = [];
    const approvalHandles = new Map<string, ApprovalHandle>();
    let messageHandler: ((place: Place, out: Outgoing, text: string, images?: unknown[]) => Promise<void>) | undefined;
    let historyGate: Promise<void> | undefined;

    const media = new MediaCache(join(root, "media"));
    const platform = new WebPlatform({
      workspace,
      inbox,
      commands,
      media,
      listSessions: () => sessionItems,
    });

    const gateway: Gateway = {
      async message(place, out, text, images) {
        if (messageHandler) {
          await messageHandler(place, out, text, images);
          return;
        }
        await out.typing();
        await out.progress("thinking…");
        await out.detail?.("ran read");
        await out.reply(`echo: ${text} (images=${images?.length ?? 0})`);
        await out.finishProgress(true);
      },
      async answerApproval(id, choice) {
        answers.push({ id, choice });
        await approvalHandles.get(id)?.settle(choice === "deny" ? "denied" : "approved");
        return true;
      },
      complete(text) {
        return text.startsWith("/s") ? [{ value: "/session", label: "/session" }] : [];
      },
      commandList() {
        return commands.list();
      },
      status() {
        return activeStatus;
      },
      async history() {
        await historyGate;
        return [{ kind: "you", text: "hi" }, { kind: "rho", text: "hello" }];
      },
    };

    const server = new WebServer({
      web: webCfg,
      sessions,
      assets: { "/index.html": { path: join(import.meta.dir, "../../src/serve.ts"), mime: "text/html" } },
      ws: platform.wsHandlers,
      onApi: (ctx) => platform.handleApi(ctx),
      onMedia: (ctx) => media.serve(ctx.url.pathname.slice("/media/".length)),
    });

    cleanups.push(async () => {
      await platform.stop();
      await server.stop();
      db.close();
      rmSync(root, { recursive: true, force: true });
    });

    return {
      root,
      workspace,
      inbox,
      commands,
      media,
      platform,
      gateway,
      server,
      answers,
      approvalHandles,
      setMessageHandler(fn: typeof messageHandler) {
        messageHandler = fn;
      },
      setStatus(s: StatusView) {
        activeStatus = s;
      },
      /** Holds every history read until the returned release is called. */
      holdHistory(): () => void {
        let release!: () => void;
        historyGate = new Promise<void>((r) => { release = r; });
        return () => { historyGate = undefined; release(); };
      },
    };
  }

  test("mirrors messages, progress, approvals, and secrets across two tabs", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();

    const tab1 = await connectWs(h.server.url);
    const tab2 = await connectWs(h.server.url);
    cleanups.push(() => {
      tab1.ws.close();
      tab2.ws.close();
    });

    const w1 = await tab1.waitFor("welcome");
    const w2 = await tab2.waitFor("welcome");
    expect(w1.status.session?.short).toBe("s1");
    expect(w2.history.length).toBe(2);

    // Tab 1 triggers a run that asks approval + secret and sends a reply
    h.setMessageHandler(async (place, out, text) => {
      expect(place.platform).toBe("web");
      await out.progress("running bash");
      const view: ApprovalView = {
        id: "ap-99",
        tool: "bash",
        detail: "Run echo hi",
        reasons: ["asks for shell"],
        alwaysRules: [],
        choices: ["once", "session", "always", "deny"],
      };
      const handle = await out.approval(view);
      h.approvalHandles.set("ap-99", handle);
      const sec = await out.secret?.("API_TOKEN");
      await out.reply(`got:${text}:${sec ?? "none"}`);
      await out.finishProgress(true);
    });

    tab1.ws.send(JSON.stringify({ type: "message", text: "deploy" }));

    // Both tabs see user_message and approval_request
    await tab2.waitFor("user_message", (f) => f.text === "deploy");
    await tab1.waitFor("approval_request", (f) => f.request.id === "ap-99");
    await tab2.waitFor("approval_request", (f) => f.request.id === "ap-99");

    // Tab 2 answers the approval -> both settle, duplicate answer ignored
    tab2.ws.send(JSON.stringify({ type: "approve", id: "ap-99", choice: "once" }));
    tab1.ws.send(JSON.stringify({ type: "approve", id: "ap-99", choice: "deny" }));
    await tab1.waitFor("approval_settled", (f) => f.id === "ap-99" && f.outcome === "approved");
    await tab2.waitFor("approval_settled", (f) => f.id === "ap-99" && f.outcome === "approved");
    expect(h.answers).toEqual([{ id: "ap-99", choice: "once" }]);

    // Tab 1 and Tab 2 receive secret request; Tab 2 submits it
    const s1 = await tab1.waitFor("secret_request");
    const s2 = await tab2.waitFor("secret_request");
    expect(s1.request.name).toBe("API_TOKEN");
    expect(s2.request.id).toBe(s1.request.id);

    tab2.ws.send(JSON.stringify({ type: "secret", id: s1.request.id, value: "s3cr3t" }));
    await tab1.waitFor("secret_settled", (f) => f.id === s1.request.id && f.submitted);
    await tab2.waitFor("secret_settled", (f) => f.id === s1.request.id && f.submitted);

    const r1 = await tab1.waitFor("reply");
    const r2 = await tab2.waitFor("reply");
    expect(r1.text).toBe("got:deploy:s3cr3t");
    expect(r2.text).toBe("got:deploy:s3cr3t");
    // A model reply is markdown; only slash command output is marked preformatted.
    expect(r1.command).toBeUndefined();

    // Slash completion works over WS
    tab1.ws.send(JSON.stringify({ type: "complete", text: "/s", seq: 42 }));
    const comp = await tab1.waitFor("completions", (f) => f.seq === 42);
    expect(comp.items[0]?.value).toBe("/session");
  });

  test("a reply broadcast while a tab's welcome is being built arrives after the welcome, not lost", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();
    const tab1 = await connectWs(h.server.url);
    cleanups.push(() => tab1.ws.close());
    await tab1.waitFor("welcome");

    const release = h.holdHistory();
    const tab2 = await connectWs(h.server.url);
    cleanups.push(() => tab2.ws.close());
    h.setMessageHandler(async (_place, out) => { await out.reply("landed mid-welcome"); });
    tab1.ws.send(JSON.stringify({ type: "message", text: "go" }));
    await tab1.waitFor("reply", (f) => f.text === "landed mid-welcome");
    expect(tab2.frames.some((f) => f.type === "welcome" || f.type === "reply")).toBe(false);

    release();
    await tab2.waitFor("reply", (f) => f.text === "landed mid-welcome");
    const types = tab2.frames.map((f) => f.type);
    expect(types.indexOf("welcome")).toBeGreaterThanOrEqual(0);
    expect(types.indexOf("welcome")).toBeLessThan(types.indexOf("reply"));
  });

  test("handles uploads to inbox, send_file downloads within workspace, and cron posts", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();

    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    // Upload image + non-image file
    const fd = new FormData();
    fd.append("file", new File([Buffer.from("pngdata")], "pic.png", { type: "image/png" }));
    fd.append("file", new File([Buffer.from("notes text")], "notes.txt", { type: "text/plain" }));
    const uploadRes = await fetch(`${h.server.url}/api/chat/upload`, {
      method: "POST",
      headers: { Origin: h.server.url },
      body: fd,
    });
    expect(uploadRes.status).toBe(200);
    const uploaded = (await uploadRes.json()) as {
      items: (
        | { kind: "image"; mimeType: string; data: string }
        | { kind: "file"; path: string; name: string }
      )[];
    };
    expect(uploaded.items.length).toBe(2);
    expect(uploaded.items[0]?.kind).toBe("image");
    expect(uploaded.items[1]?.kind).toBe("file");
    if (uploaded.items[1]?.kind === "file") {
      expect(uploaded.items[1].path.startsWith(h.inbox)).toBe(true);
    }

    // Create a workspace file and emit via outgoing.attach
    const reportPath = join(h.workspace, "report.md");
    writeFileSync(reportPath, "# Report\nDone.");
    const outsidePath = join(h.root, "secret.txt");
    writeFileSync(outsidePath, "do not leak");

    const out = h.platform.outgoing(WEB_PLACE_ID)!;
    await out.attach(outsidePath, "nope");
    await out.attach(reportPath, "Monthly report");

    const attachFrame = await tab.waitFor("attach");
    expect(attachFrame.file.name).toBe("report.md");
    expect(attachFrame.file.caption).toBe("Monthly report");

    const dlRes = await fetch(`${h.server.url}${attachFrame.file.url}`);
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe("# Report\nDone.");

    // An image rho sends is served inline so the WebUI can show it as a thumbnail.
    const imagePath = join(h.workspace, "chart.png");
    writeFileSync(imagePath, "chart bytes");
    await out.attach(imagePath);
    const imageFrame = await tab.waitFor("attach", (f) => f.file.name === "chart.png");
    const imageRes = await fetch(`${h.server.url}${imageFrame.file.url}`);
    expect(imageRes.headers.get("content-type")).toBe("image/png");
    expect(imageRes.headers.get("content-disposition")).toStartWith("inline");
    expect(await imageRes.text()).toBe("chart bytes");

    // SVG could run script on rho's origin, so it downloads instead of rendering inline.
    const svgPath = join(h.workspace, "icon.svg");
    writeFileSync(svgPath, "<svg/>");
    await out.attach(svgPath);
    const svgFrame = await tab.waitFor("attach", (f) => f.file.name === "icon.svg");
    const svgRes = await fetch(`${h.server.url}${svgFrame.file.url}`);
    expect(svgRes.headers.get("content-type")).toBe("image/svg+xml");
    expect(svgRes.headers.get("content-disposition")).toStartWith("attachment");

    // Cron post reaches web tabs
    const posted = await h.platform.post(WEB_PLACE.platform + ":" + WEB_PLACE.key, "Cron finished");
    expect(posted.length).toBe(1);
    const cronFrame = await tab.waitFor("cron_post");
    expect(cronFrame.text).toBe("Cron finished");
  });

  test("pushes status (title, running) with the session list, and notices, to every tab", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    const out = h.platform.outgoing(WEB_PLACE_ID)!;
    out.status?.({ session: { short: "s1", title: "Named later" }, model: "m/x", contextTokens: 10, contextWindow: 100, running: false });
    const statusFrame = await tab.waitFor("status");
    expect(statusFrame.status.session?.title).toBe("Named later");
    const sessionsFrame = await tab.waitFor("sessions");
    expect(sessionsFrame.sessions[0]?.short).toBe("s1");

    await out.notice?.("MCP servers:\n  gitea: connected (21 tools)");
    const noticeFrame = await tab.waitFor("notice");
    expect(noticeFrame.text).toBe("MCP servers:\n  gitea: connected (21 tools)");
  });

  test("preserves slash command replies without wiping transcript via history broadcast", async () => {
    const h = setupHarness();
    h.platform; // ensure platform built
    // Register /session to return session list reply without reloading history unless /session load
    const commands = new CommandRegistry();
    commands.register({
      name: "new",
      aliases: [],
      usage: "/new",
      description: "New session",
      run: async () => "Started new.",
    });
    commands.register({
      name: "session",
      aliases: [],
      usage: "/session [list | load <id>]",
      description: "Session commands",
      run: async (c) => (c.args === "list" ? "s1  First  attached here" : `Loaded ${c.args}`),
    });

    const p2 = new WebPlatform({
      workspace: h.workspace,
      inbox: h.inbox,
      commands,
      listSessions: () => [],
    });
    const gw: Gateway = {
      async message(_place, out, text) {
        const matched = commands.match(text);
        if (matched) {
          const outText = await matched.command.run({ place: WEB_PLACE, out, args: matched.args, router: {} as never });
          if (outText) await out.reply(outText);
          return;
        }
      },
      async answerApproval() { return true; },
      complete() { return []; },
      commandList() { return commands.list(); },
      status() { return { model: "openai/gpt-4o", contextTokens: 0, contextWindow: 128000 }; },
      history() { return [{ kind: "you", text: "old" }]; },
    };
    const db = openDb(join(h.root, "rho2.db"));
    const srv = new WebServer({
      web: { enabled: true, listen: "127.0.0.1:0", hostname: "127.0.0.1", port: 0, trustedProxies: [], trustedLan: [], hosts: [] },
      sessions: new WebSessionStore(db),
      ws: p2.wsHandlers,
    });
    await p2.start(gw);
    srv.start();
    cleanups.push(async () => {
      await p2.stop();
      await srv.stop();
      db.close();
    });

    const tab = await connectWs(srv.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    tab.ws.send(JSON.stringify({ type: "message", text: "/session list" }));
    const reply = await tab.waitFor("reply");
    expect(reply.text).toBe("s1  First  attached here");
    // Command output must keep its line breaks in the WebUI (it is not markdown).
    expect(reply.command).toBe(true);
    await Bun.sleep(30);
    expect(tab.frames.filter((f) => f.type === "history")).toHaveLength(0);

    tab.ws.send(JSON.stringify({ type: "message", text: "/session load s1" }));
    await tab.waitFor("history");
  });

  test("/api/files/:token stats file size at download time, returns 404 after removal, and returns 400 on malformed token", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();

    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    const filePath = join(h.workspace, "growing.txt");
    writeFileSync(filePath, "short");
    const out = h.platform.outgoing(WEB_PLACE_ID)!;
    await out.attach(filePath);
    const frame = await tab.waitFor("attach");

    // Mutate file size after attach registration
    writeFileSync(filePath, "much longer contents now!");
    const dl1 = await fetch(`${h.server.url}${frame.file.url}`);
    expect(dl1.status).toBe(200);
    expect(dl1.headers.get("content-length")).toBe(String("much longer contents now!".length));
    expect(await dl1.text()).toBe("much longer contents now!");

    // Deleting file after attach stops serving it (isInsideDir realpath fails -> 403, or stat ENOENT -> 404)
    rmSync(filePath);
    const dl2 = await fetch(`${h.server.url}${frame.file.url}`);
    expect([403, 404]).toContain(dl2.status);

    // Malformed percent encoding returns 400
    const bad = await fetch(`${h.server.url}/api/files/%ZZ`);
    expect(bad.status).toBe(400);
  });

  test("a long command does not block later messages from the same connection", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    h.setMessageHandler(async (_place, out, text) => {
      if (text === "long") {
        await Promise.withResolvers<void>().promise;
      }
      await out.reply(`echo: ${text}`);
    });

    tab.ws.send(JSON.stringify({ type: "message", text: "long" }));
    await tab.waitFor("user_message", (f) => f.text === "long");
    tab.ws.send(JSON.stringify({ type: "message", text: "next" }));
    const reply = await tab.waitFor("reply", (f) => f.text === "echo: next");
    expect(reply.text).toBe("echo: next");
  });

  test("shows a command's start text at once and posts a dispatch failure as an error", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    h.setMessageHandler(async () => {
      throw new Error("btw exploded");
    });
    tab.ws.send(JSON.stringify({ type: "message", text: "/slow" }));

    // The start text arrives before the command's result (which here is a failure).
    const notice = await tab.waitFor("notice", (f) => f.text === "💬 thinking…");
    expect(notice.text).toBe("💬 thinking…");
    const error = await tab.waitFor("error", (f) => f.message === "btw exploded");
    expect(error.message).toBe("btw exploded");
  });

  test("caches owner images and serves them at /media/<sha256> with an immutable cache header", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    const bytes = Buffer.from("png bytes for the webui");
    tab.ws.send(JSON.stringify({
      type: "message",
      text: "look at this",
      images: [{ type: "image", data: bytes.toString("base64"), mimeType: "image/png" }],
    }));

    const frame = await tab.waitFor("user_message", (f) => f.text === "look at this");
    expect(frame.imageCount).toBe(1);
    expect(frame.images).toHaveLength(1);
    const url = frame.images![0]!;
    expect(url).toMatch(/^\/media\/[0-9a-f]{64}$/);

    const res = await fetch(`${h.server.url}${url}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);

    // Malformed and unknown hashes never reach the filesystem.
    expect((await fetch(`${h.server.url}/media/%ZZ`)).status).toBe(404);
    expect((await fetch(`${h.server.url}/media/${"a".repeat(64)}`)).status).toBe(404);
  });

  test("emits btw frame for 💬 btw replies and does not clobber active run progress on mid-run commands", async () => {
    const h = setupHarness();
    const commands = new CommandRegistry();
    commands.register({
      name: "btw",
      aliases: [],
      usage: "<question>",
      description: "Side question",
      run: async (c) => `💬 btw\n\nAnswer to ${c.args}`,
    });
    const p2 = new WebPlatform({
      workspace: h.workspace,
      inbox: h.inbox,
      commands,
      listSessions: () => [],
    });
    let running = true;
    const gw: Gateway = {
      async message(_place, out, text) {
        const matched = commands.match(text);
        if (matched) {
          const reply = await matched.command.run({ place: WEB_PLACE, out, args: matched.args, router: {} as never });
          if (reply) await out.reply(reply);
        }
      },
      async answerApproval() { return true; },
      complete() { return []; },
      commandList() { return commands.list(); },
      status() { return { model: "openai/gpt-4o", contextTokens: 100, contextWindow: 128000, running }; },
      history() { return []; },
    };
    const db = openDb(join(h.root, "rho-btw.db"));
    const srv = new WebServer({
      web: { enabled: true, listen: "127.0.0.1:0", hostname: "127.0.0.1", port: 0, trustedProxies: [], trustedLan: [], hosts: [] },
      sessions: new WebSessionStore(db),
      ws: p2.wsHandlers,
    });
    await p2.start(gw);
    srv.start();
    cleanups.push(async () => {
      await p2.stop();
      await srv.stop();
      db.close();
    });

    const tab = await connectWs(srv.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    tab.ws.send(JSON.stringify({ type: "message", text: "/btw what port?" }));
    const btwFrame = await tab.waitFor("btw");
    expect(btwFrame.text).toBe("Answer to what port?");
    await Bun.sleep(30);
    expect(tab.frames.filter((f) => f.type === "finish_progress")).toHaveLength(0);
    expect(tab.frames.filter((f) => f.type === "user_message")).toHaveLength(0);

    running = false;
  });

  test("/skill echoes the owner, treats the answer as model output, and leaves run progress open", async () => {
    const h = setupHarness();
    h.commands.register({ name: "skill", aliases: [], usage: "<name> [task]", description: "Run a skill", run: async () => {} });
    h.setMessageHandler(async (_place, out) => {
      await out.progress("running the skill");
      await out.reply("skill answer");
    });
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    const dispatch = h.platform.dispatchMessage("/skill alpha hello");
    const reply = await tab.waitFor("reply", (frame) => frame.text === "skill answer");
    await dispatch;
    expect(tab.frames.filter((frame) => frame.type === "user_message").map((frame) => frame.text)).toEqual(["/skill alpha hello"]);
    expect(reply.command).not.toBe(true);
    expect(tab.frames.filter((frame) => frame.type === "finish_progress")).toHaveLength(0);
  });

  test("/skill list and /skill remove are ordinary commands: plain-text replies, no echo", async () => {
    const h = setupHarness();
    h.commands.register({ name: "skill", aliases: [], usage: "<name> [task]", description: "Run a skill", run: async () => {} });
    h.setMessageHandler(async (_place, out) => {
      await out.reply("alpha — does a\nbeta — does b");
    });
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    await h.platform.dispatchMessage("/skill list");
    const reply = await tab.waitFor("reply", (frame) => frame.text === "alpha — does a\nbeta — does b");
    expect(reply.command).toBe(true);
    expect(tab.frames.filter((frame) => frame.type === "user_message")).toHaveLength(0);
  });

  test("broadcasts Activity run and pinned frames to an authenticated tab", async () => {
    const h = setupHarness();
    await h.platform.start(h.gateway);
    h.server.start();
    const tab = await connectWs(h.server.url);
    cleanups.push(() => tab.ws.close());
    await tab.waitFor("welcome");

    const run: RunRecord = {
      id: "r1", kind: "chat", sessionId: "sess-1", place: "web:web", cronEntryId: null, trigger: "message",
      startedAt: 1000, endedAt: 2000, status: "done", turns: 1, replyHead: "hi", skipped: [], skippedDismissed: false,
      errorDismissed: false, notResumed: false,
    };
    h.platform.broadcastActivityRun(run);
    const frame = await tab.waitFor("activity_run");
    expect(frame.run).toEqual(run);

    h.platform.broadcastActivityPinned();
    await tab.waitFor("activity_pinned");
  });
});
