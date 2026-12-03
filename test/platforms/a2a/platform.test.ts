import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { A2aPlatformConfig } from "../../../src/config/platforms.ts";
import type { Gateway, Outgoing, Place } from "../../../src/gateway/platform.ts";
import type { ApprovalView } from "../../../src/approval/view.ts";
import { A2aPlatform } from "../../../src/platforms/a2a/platform.ts";
import { openDb, WebSessionStore } from "../../../src/store/db.ts";
import { WebServer } from "../../../src/web/server.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const cfg: A2aPlatformConfig = {
  enabled: true,
  tokenEnv: "RHO_A2A_TOKEN",
  token: "sekret",
  name: "rho-test",
  description: "test rho",
  idleOffloadDays: 30,
};
const web = {
  enabled: true,
  listen: "127.0.0.1:0",
  hostname: "127.0.0.1",
  port: 0,
  trustedLan: [],
  trustedProxies: [],
  hosts: [],
};

let dir: string;
let db: ReturnType<typeof openDb>;
let server: WebServer;
let platform: A2aPlatform;
let sent: { place: Place; text: string }[];
let stopped: Place[];
let views: ApprovalView[];
let resumeHold: (() => void) | undefined;
let gateway: Gateway;
let slow: (() => void) | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-a2a-platform-"));
  sent = [];
  stopped = [];
  views = [];
  resumeHold = undefined;
  slow = undefined;
  const home: Outgoing = {
    reply: async () => {},
    typing: async () => {},
    progress: async () => {},
    finishProgress: async () => {},
    ack: async () => {},
    attach: async () => {},
    approval: async (view) => { views.push(view); return { settle: async () => {} }; },
  };
  gateway = {
    message: async (place: Place, out: Outgoing, text: string) => {
      sent.push({ place, text });
      if (text === "attach") {
        await out.attach(join(dir, "note.txt"), "the note");
        await out.reply("attached");
        return;
      }
      if (text === "approval") {
        try {
          const handle = await out.approval({
            id: "a1", tool: "bash", detail: "rm -rf", reasons: ["test"], alwaysRules: [], choices: ["once", "deny"],
            peerRequest: { from: "a2a:ctx-1", text: "the peer asked" },
          });
          await handle.settle("allowed");
          await out.reply("approved");
        } catch (e) {
          await out.reply(`error:${(e as Error).message}`);
        }
        return;
      }
      if (text === "slow") {
        const { promise, resolve } = Promise.withResolvers<void>();
        slow = resolve;
        void promise.then(() => out.reply("slow done"));
        return;
      }
      if (text === "hold") {
        const { promise, resolve } = Promise.withResolvers<void>();
        resumeHold = resolve;
        void promise.then(() => out.reply("held"));
        return;
      }
      await out.reply(`ok:${text}`);
    },
    stop: async (place: Place) => {
      stopped.push(place);
      resumeHold?.();
      await Promise.resolve();
      return "Stopped.";
    },
  } as unknown as Gateway;
  platform = new A2aPlatform(cfg, {
    workspace: dir,
    homeOutgoing: async () => home,
    log: quiet,
  });
  db = openDb(":memory:");
  server = new WebServer({ web, sessions: new WebSessionStore(db), a2a: platform, log: quiet });
  server.start();
});

afterEach(async () => {
  await server.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const rpc = (method: string, params: unknown, token = "sekret") =>
  fetch(`${server.url}/a2a`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

const post = async (method: string, params: unknown, token = "sekret") =>
  (await (await rpc(method, params, token)).json()) as Record<string, unknown>;

const sendParams = (text: string, contextId?: string, extra: Record<string, unknown> = {}) => ({
  message: {
    kind: "message",
    messageId: `m-${text}`,
    role: "user",
    parts: [{ kind: "text", text }],
    ...(contextId ? { contextId } : {}),
  },
  configuration: { blocking: false },
  ...extra,
});

describe("A2A platform", () => {
  test("starts and serves the Agent Card", async () => {
    await platform.start(gateway);
    const res = await fetch(`${server.url}/.well-known/agent-card.json`);
    expect(res.status).toBe(200);
    const card = await res.json() as Record<string, unknown>;
    expect(card.name).toBe("rho-test");
    expect(card.preferredTransport).toBe("JSONRPC");
    expect(card.url).toBe(`${server.url}/a2a`);
    expect((card.capabilities as { streaming?: boolean }).streaming).toBe(false);
  });

  test("rejects a missing or wrong Bearer token", async () => {
    await platform.start(gateway);
    expect((await rpc("message/send", sendParams("hi"), "")).status).toBe(401);
    expect((await rpc("message/send", sendParams("hi"), "wrong")).status).toBe(401);
  });

  test("message/send runs through the gateway; tasks/get completes; context reuse keeps the place", async () => {
    await platform.start(gateway);
    const first = await post("message/send", sendParams("hello", "ctx-1", { configuration: { blocking: true } }));
    const task = first.result as { id: string; contextId: string };
    expect(task.contextId).toBe("ctx-1");
    expect(sent[0]!.place.key).toBe("ctx-1");
    expect(sent[0]!.text).toBe("hello");
    const got = await post("tasks/get", { id: task.id });
    const done = got.result as { status: { state: string; message: { parts: { text: string }[] } } };
    expect(done.status.state).toBe("completed");
    expect(done.status.message.parts[0]!.text).toBe("ok:hello");

    await post("message/send", sendParams("again", "ctx-1", { configuration: { blocking: true } }));
    expect(sent[1]!.place.key).toBe("ctx-1");
    await post("message/send", sendParams("other", undefined, { configuration: { blocking: true } }));
    expect(sent[2]!.place.key).not.toBe("ctx-1");
  });

  test("a non-blocking command returns before it finishes", async () => {
    await platform.start(gateway);
    const started = await post("message/send", sendParams("slow", "ctx-1"));
    const task = started.result as { id: string; status: { state: string } };
    expect(task.status.state).toBe("submitted");
    expect(slow).toBeDefined();
    slow!();
    await Promise.resolve();
    await Promise.resolve();
    const done = (await post("tasks/get", { id: task.id })).result as { status: { state: string; message: { parts: { text: string }[] } } };
    expect(done.status.state).toBe("completed");
    expect(done.status.message.parts[0]!.text).toBe("slow done");
  });

  test("blocking message/send returns the completed task", async () => {
    await platform.start(gateway);
    const sentTask = await post("message/send", { ...sendParams("blocking"), configuration: { blocking: true } });
    const task = sentTask.result as { status: { state: string; message: { parts: { text: string }[] } } };
    expect(task.status.state).toBe("completed");
    expect(task.status.message.parts[0]!.text).toBe("ok:blocking");
  });

  test("attach becomes a FilePart artifact", async () => {
    writeFileSync(join(dir, "note.txt"), "a note");
    await platform.start(gateway);
    const sentTask = await post("message/send", sendParams("attach", undefined, { configuration: { blocking: true } }));
    const task = (await post("tasks/get", { id: (sentTask.result as { id: string }).id })).result as {
      status: { state: string };
      artifacts: { parts: { kind: string; file?: { bytes?: string; name?: string } }[] }[];
    };
    expect(task.status.state).toBe("completed");
    expect(task.artifacts[0]!.parts[0]!.kind).toBe("file");
    expect(task.artifacts[0]!.parts[0]!.file?.name).toBe("note.txt");
    expect(Buffer.from(task.artifacts[0]!.parts[0]!.file!.bytes!, "base64").toString()).toBe("a note");
  });

  test("approval is forwarded to the home outgoing and labels the peer request", async () => {
    await platform.start(gateway);
    const sentTask = await post("message/send", sendParams("approval", "ctx-1", { configuration: { blocking: true } }));
    const task = (await post("tasks/get", { id: (sentTask.result as { id: string }).id })).result as {
      status: { state: string; message: { parts: { text: string }[] } };
    };
    expect(task.status.state).toBe("completed");
    expect(task.status.message.parts[0]!.text).toBe("approved");
    expect(views[0]!.peerRequest).toEqual({ from: "a2a:ctx-1", text: "the peer asked" });
    expect(views[0]!.reasons.join("\n")).toContain("the A2A peer's request:\n> the peer asked");
  });

  test("tasks/cancel stops the place and cancels the task", async () => {
    await platform.start(gateway);
    const sentTask = await post("message/send", sendParams("hold", "ctx-1"));
    const task = sentTask.result as { id: string };
    const cancelled = await post("tasks/cancel", { id: task.id });
    expect((cancelled.result as { status: { state: string } }).status.state).toBe("canceled");
    expect(stopped.map((p) => p.key)).toEqual(["ctx-1"]);
  });

  test("an approval with no home channel fails closed", async () => {
    const isolated = new A2aPlatform(cfg, { workspace: dir, homeOutgoing: async () => undefined, log: quiet });
    const g = {
      message: async (_place: Place, out: Outgoing) => {
        try {
          await out.approval({
            id: "a1", tool: "bash", detail: "rm -rf", reasons: [], alwaysRules: [], choices: ["once", "deny"],
            peerRequest: { from: "a2a:ctx-1", text: "do it" },
          });
          await out.reply("approved");
        } catch (e) {
          await out.reply(`error:${(e as Error).message}`);
        }
      },
    } as unknown as Gateway;
    await isolated.start(g);
    const call = async (method: string, params: unknown) => {
      const req = new Request("http://local/a2a", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer sekret" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      const res = await isolated.handle(req, new URL(req.url));
      if (!res) throw new Error("the A2A platform did not handle the request");
      return (await res.json()) as Record<string, unknown>;
    };
    const sentTask = await call("message/send", sendParams("approval"));
    const id = (sentTask.result as { id: string }).id;
    const done = (await call("tasks/get", { id })).result as { status: { state: string; message: { parts: { text: string }[] } } };
    expect(done.status.state).toBe("completed");
    expect(done.status.message.parts[0]!.text).toContain("no home channel or WebUI");
  });

  test("the out-of-task outgoing forwards approvals after a restart", async () => {
    await platform.start(gateway);
    const out = platform.outgoing("a2a:ctx-1");
    expect(out).toBeDefined();
    await out!.approval({
      id: "a1", tool: "bash", detail: "rm -rf", reasons: ["test"], alwaysRules: [], choices: ["once", "deny"],
      peerRequest: { from: "a2a:ctx-1", text: "resume request" },
    });
    expect(views[0]!.peerRequest).toEqual({ from: "a2a:ctx-1", text: "resume request" });
    expect(views[0]!.reasons.join("\n")).toContain("the A2A peer's request:\n> resume request");
  });

  test("unknown methods and streaming return JSON-RPC errors", async () => {
    await platform.start(gateway);
    const unknown = await post("nope/nope", {});
    expect((unknown.error as { code: number }).code).toBe(-32601);
    const stream = await post("message/stream", sendParams("hi"));
    expect((stream.error as { code: number }).code).toBe(-32004);
  });
});
