import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Socket } from "bun";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gateway, Outgoing, Place, StatusView } from "../../src/gateway/platform.ts";
import { encode, MAX_LINE, parseServerFrame, PROTOCOL_VERSION, type ServerFrame } from "../../src/tui/protocol.ts";
import { chunkHistory, listenTui, type TuiServer } from "../../src/tui/server.ts";

const place: Place = { platform: "tui", key: "tui", title: "tui" };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };

let dir: string;
let sock: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-tui-sock-"));
  sock = join(dir, "rho.sock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A gateway that records what it was asked and lets a test drive replies. */
const status = (title: string): StatusView =>
  ({ session: { short: "a3f9", title }, model: "p/a", contextTokens: 10, contextWindow: 100 });

function fakeGateway(current: StatusView = status("Tidy the repo")) {
  const messages: { text: string; images?: unknown }[] = [];
  const answers: { id: string; choice: string }[] = [];
  let out: Outgoing | undefined;
  const gw: Gateway = {
    async message(_p, o, text, images) { messages.push({ text, images }); out = o; },
    async answerApproval(id, choice) { answers.push({ id, choice }); return answers.length === 1; },
    complete: () => [],
    commandList: () => [{ name: "help", description: "List commands", usage: "" }],
    status: () => current,
  };
  return { gw, messages, answers, out: () => out };
}

/** A raw client over Bun.connect that collects parsed frames. */
function client(path: string, onFrame?: (f: ServerFrame) => void) {
  const frames: ServerFrame[] = [];
  let buffered = "";
  let closed = "";
  const ready = Promise.withResolvers<Socket<undefined>>();
  void Bun.connect<undefined>({
    unix: path,
    socket: {
      open(socket) { ready.resolve(socket); },
      data(_s, chunk) {
        buffered += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        for (;;) {
          const nl = buffered.indexOf("\n");
          if (nl < 0) break;
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          const f = parseServerFrame(line);
          if ("error" in f) throw new Error(`bad server frame: ${f.error}`);
          frames.push(f);
          onFrame?.(f);
        }
      },
      close() { closed = "closed"; },
      error() { closed = "error"; },
    },
  }).catch(() => { closed = "refused"; });
  return {
    frames,
    ready: ready.promise,
    closed: () => closed,
    async send(line: string) { (await ready.promise).write(line); },
    async hello(v = PROTOCOL_VERSION) { await this.send(encode({ t: "hello", v })); },
  };
}

/** Polls until cond() holds; every call yields to the socket, so no fixed wait is needed. */
async function until(cond: () => boolean, label: string) {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

let server: TuiServer | undefined;
afterEach(async () => { await server?.close(); server = undefined; });

describe("handshake", () => {
  test("the hello carries the gateway's commands", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => c.frames.length >= 1, "hello frame");
    expect(c.frames[0]).toEqual({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [{ name: "help", description: "List commands", usage: "" }] });
    expect(server.connected()).toBe(true);
  });

  test("the handshake sends hello then the current status", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => c.frames.length === 2, "the status frame");
    expect(c.frames[1]).toEqual({ t: "status", view: status("Tidy the repo") });
  });

  test("a status while nobody is connected is not held", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const o = server.outgoing();
    o.status!(status("one"));
    o.status!(status("two"));
    await o.reply("hi");
    const c = client(sock);
    await c.hello();
    await until(() => c.frames.length === 3, "hello, status, reply");
    expect(c.frames).toEqual([
      { t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [{ name: "help", description: "List commands", usage: "" }] },
      { t: "status", view: status("Tidy the repo") },
      { t: "reply", text: "hi" },
    ]);
  });

  test("a wrong version is refused", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello(PROTOCOL_VERSION + 1);
    await until(() => c.frames.some((f) => f.t === "refused"), "refusal");
    expect(c.frames[0]).toMatchObject({ t: "refused" });
    expect(server.connected()).toBe(false);
  });

  test("a silent client is dropped at the handshake deadline", async () => {
    const g = fakeGateway();
    let fire: (() => void) | undefined;
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet, after: (fn) => { fire = fn; return () => {}; } });
    const c = client(sock);
    await c.ready;
    await until(() => fire !== undefined, "the deadline to be scheduled");
    fire!();
    await until(() => c.frames.some((f) => f.t === "refused"), "the handshake refusal");
  });

  test("a second client is refused, not queued", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const a = client(sock);
    await a.hello();
    await until(() => server!.connected(), "the first client");
    const b = client(sock);
    await b.ready;
    await until(() => b.frames.length > 0, "the second client's answer");
    expect(b.frames[0]).toEqual({ t: "refused", why: "another client is connected" });
    expect(server.connected()).toBe(true);
  });

  test("a bad frame is refused and closes the client", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send('{"t":"launch"}\n');
    await until(() => c.frames.some((f) => f.t === "refused"), "the refusal");
    expect(c.frames.at(-1)).toMatchObject({ t: "refused" });
  });
});

describe("frames drive the gateway", () => {
  test("a message reaches the gateway and its reply comes back", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send(encode({ t: "message", text: "hello there", images: [{ mime: "image/png", data: "AAAA" }] }));
    await until(() => g.messages.length === 1, "the message");
    expect(g.messages[0]!.text).toBe("hello there");
    expect(g.messages[0]!.images).toEqual([{ type: "image", data: "AAAA", mimeType: "image/png" }]);
    await g.out()!.reply("the answer");
    await until(() => c.frames.some((f) => f.t === "reply"), "the reply frame");
    expect(c.frames.at(-1)).toEqual({ t: "reply", text: "the answer" });
  });

  test("every Outgoing method becomes its frame", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send(encode({ t: "message", text: "go" }));
    await until(() => g.out() !== undefined, "an Outgoing");
    const out = g.out()!;
    await out.detail?.("✓ read: notes.md");
    await out.progress("3/200: bash ls");
    await out.finishProgress(false);
    await out.ack("steered");
    await out.attach("/w/notes.md", "the notes");
    const handle = await out.approval({
      id: "id1", tool: "bash", detail: "rm -rf build", reasons: ["recursive deletion"],
      alwaysRules: ["Bash(rm -rf*)"], choices: ["once", "session", "always", "deny"],
      session: { short: "a3f9", title: "Tidy" }, attached: true,
    });
    await handle.settle("✅ Allowed once.");
    await until(() => c.frames.length >= 8, "all the frames");
    expect(c.frames.slice(2)).toEqual([
      { t: "detail", line: "✓ read: notes.md" },
      { t: "progress", line: "3/200: bash ls" },
      { t: "finishProgress", ok: false },
      { t: "ack", kind: "steered" },
      { t: "attach", path: "/w/notes.md", caption: "the notes" },
      { t: "approval", view: {
        id: "id1", tool: "bash", detail: "rm -rf build", reasons: ["recursive deletion"],
        alwaysRules: ["Bash(rm -rf*)"], choices: ["once", "session", "always", "deny"],
        session: { short: "a3f9", title: "Tidy" }, attached: true,
      } },
      { t: "settle", id: "id1", outcome: "✅ Allowed once." },
    ]);
  });

  test("a status reaches the connected client", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send(encode({ t: "message", text: "go" }));
    await until(() => g.out() !== undefined, "an Outgoing");
    const live = { session: { short: "a3f9", title: "Fixing the build" }, model: "p/a", contextTokens: null, contextWindow: null };
    g.out()!.status!(live);
    await until(() => c.frames.length >= 3, "the status frame");
    expect(c.frames.at(-1)).toEqual({ t: "status", view: live });
  });

  test("an approval answer reaches the gateway, and a stale one settles as no longer pending", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send(encode({ t: "approval", id: "a1", choice: "session" }));
    await until(() => g.answers.length === 1, "the first answer");
    expect(g.answers[0]).toEqual({ id: "a1", choice: "session" });
    await c.send(encode({ t: "approval", id: "a2", choice: "deny" }));
    await until(() => g.answers.length === 2, "the second answer");
    await until(() => c.frames.some((f) => f.t === "settle"), "the stale-button settle");
    expect(c.frames.at(-1)).toEqual({ t: "settle", id: "a2", outcome: "This approval is no longer pending." });
  });

  test("a message before the handshake is ignored", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.send(encode({ t: "message", text: "too early" }));
    await new Promise((r) => setTimeout(r, 10));
    expect(g.messages).toHaveLength(0);
  });
});

describe("the socket file", () => {
  test("is 0600 and gone after close", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    expect(statSync(sock).mode & 0o777).toBe(0o600);
    await server.close();
    expect(existsSync(sock)).toBe(false);
    server = undefined;
  });

  test("a stale socket file from a crashed serve does not block the listen", async () => {
    Bun.write(sock, "");
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    expect(server.connected()).toBe(false);
  });
});

describe("a client that goes away", () => {
  test("does not throw out of the server, and the next client works", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const a = client(sock);
    await a.hello();
    await until(() => server!.connected(), "the first client");
    (await a.ready).end();
    await until(() => !server!.connected(), "the disconnect to be noticed");
    const b = client(sock);
    await b.hello();
    await until(() => server!.connected(), "the second client");
    await b.send(encode({ t: "message", text: "after the restart" }));
    await until(() => g.messages.length === 1, "the message from the new client");
  });

  test("writing to a client that vanished only logs", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const a = client(sock);
    await a.hello();
    await until(() => server!.connected(), "the handshake");
    await a.send(encode({ t: "message", text: "go" }));
    await until(() => g.out() !== undefined, "an Outgoing");
    (await a.ready).end();
    await until(() => !server!.connected(), "the disconnect");
    await g.out()!.reply("nobody is listening");
  });
});

describe("a client that leaves while an approval is pending", () => {
  test("a disconnect no longer ends the run's prompt", async () => {
    const answers: string[] = [];
    let out: Outgoing | undefined;
    const gw: Gateway = {
      message: async (_p, o) => { out = o; },
      answerApproval: async (id, choice) => { answers.push(`${id}:${choice}`); return true; },
      complete: () => [],
      commandList: () => [],
      status: () => status("x"),
    };
    server = await listenTui({ path: sock, gateway: gw, place, log: quiet });
    const a = client(sock);
    await a.hello();
    await until(() => server!.connected(), "the handshake");
    await a.send(encode({ t: "message", text: "go" }));
    await until(() => out !== undefined, "an Outgoing");
    const view = { id: "p1", tool: "bash", detail: "ls", reasons: ["r"], alwaysRules: [], choices: ["once", "deny"] as ("once" | "deny")[], session: { short: "a3f9", title: "T" }, attached: true };
    await out!.approval(view);
    await until(() => a.frames.some((f) => f.t === "approval"), "the prompt");
    (await a.ready).end();
    await until(() => !server!.connected(), "the disconnect");
    expect(answers).toEqual([]);
    const b = client(sock);
    await b.hello();
    await until(() => b.frames.some((f) => f.t === "approval"), "the prompt again");
    expect(b.frames.map((f) => f.t)).toEqual(["hello", "status", "approval"]);
    expect(answers).toEqual([]);
  });
});

describe("frames while nobody is connected", () => {
  test("held frames flush in order on connect", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const out = server.outgoing();
    const handle = await out.approval({ id: "p1", tool: "bash", detail: "ls", reasons: [], alwaysRules: [], choices: ["once", "deny"], session: { short: "a3f9", title: "T" }, attached: true });
    await handle.settle("done");
    expect(server.post("cron says")).toHaveLength(1);
    const c = client(sock);
    await c.hello();
    await until(() => c.frames.length === 5, "the held frames");
    expect(c.frames.map((f) => f.t)).toEqual(["hello", "status", "approval", "settle", "reply"]);
  });

  test("the hold drops the oldest past 256, with one warning", async () => {
    const g = fakeGateway();
    const warnings: string[] = [];
    server = await listenTui({ path: sock, gateway: g.gw, place, log: { ...quiet, warn: (m: string) => { warnings.push(m); } } as never });
    const out = server.outgoing();
    for (let i = 0; i < 300; i++) await out.reply(`r${i}`);
    expect(warnings).toHaveLength(1);
    const c = client(sock);
    await c.hello();
    await until(() => c.frames.length === 258, "the held frames");
    expect(c.frames[2]).toEqual({ t: "reply", text: "r44" });
    expect(c.frames.at(-1)).toEqual({ t: "reply", text: "r299" });
  });

  test("a complete frame is answered with the gateway's completions", async () => {
    const g = fakeGateway();
    g.gw.complete = (t) => [{ value: `${t}!`, label: "l" }];
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send(encode({ t: "complete", id: "q1", text: "/stop a" }));
    await until(() => c.frames.some((f) => f.t === "completions"), "the completions");
    expect(c.frames.at(-1)).toEqual({ t: "completions", id: "q1", items: [{ value: "/stop a!", label: "l" }] });
  });
});

describe("a client that never reads", () => {
  test("its frames are not silently dropped: the queue grows and the client is disconnected", async () => {
    const warnings: string[] = [];
    const log = { debug() {}, info() {}, warn: (m: string) => { warnings.push(m); }, error() {}, setLevel() {} };
    let out: import("../../src/gateway/platform.ts").Outgoing | undefined;
    server = await listenTui({
      path: sock, place, log,
      gateway: { message: async (_p, o) => { out = o; }, answerApproval: async () => true, complete: () => [], commandList: () => [], status: () => status("x") },
    });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    await c.send(encode({ t: "message", text: "go" }));
    await until(() => out !== undefined, "an Outgoing");
    // 64 KiB frames: the kernel buffer fills, so write() returns 0 and frames must stay queued.
    // Bun's unix write accepts into its own buffer, so bytes in flight is what grows; the bound is on those.
    for (let i = 0; i < 400; i++) await out!.reply("x".repeat(65536));
    await until(() => !server!.connected(), "the server to disconnect the client");
    expect(warnings.some((w) => w.includes("fell behind"))).toBe(true);
  }, 30_000);
});

describe("two serves on one data dir", () => {
  test("the second refuses to take the first's live socket", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    await expect(listenTui({ path: sock, gateway: g.gw, place, log: quiet })).rejects.toThrow("in use by another rho serve");
    // The first is untouched.
    expect(existsSync(sock)).toBe(true);
  });

  test("a stale socket file (no server behind it) is replaced", async () => {
    // Bun's stop() removes its own socket file; a crashed process leaves one behind, which a plain file stands
    // in for here: the listen must not treat it as a live server.
    writeFileSync(sock, "");
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    expect(server.connected()).toBe(false);
  });
});

describe("a client that never sends a newline", () => {
  test("is disconnected once the buffer passes the line limit", async () => {
    const g = fakeGateway();
    const warnings: string[] = [];
    server = await listenTui({
      path: sock, place, log: { debug() {}, info() {}, warn: (m: string) => { warnings.push(m); }, error() {}, setLevel() {} },
      gateway: g.gw,
    });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "the handshake");
    // 3 MB with no newline at all: the buffer must not grow past MAX_LINE (1 MiB). Small pauses let the
    // server's data handler see each chunk, as a real client would send them.
    for (let i = 0; i < 6; i++) {
      await c.send("x".repeat(500_000));
      await new Promise((r) => setTimeout(r, 100));
    }
    await until(() => !server!.connected(), "the disconnect");
    expect(warnings.some((w) => w.includes("oversized line"))).toBe(true);
  }, 30_000);
});

test("a secret ask over outgoing resolves with the client's answer; a disconnect leaves it unanswered", async () => {
  const g = fakeGateway();
  server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
  const c = client(sock);
  await c.hello();
  await until(() => c.frames.some((f) => f.t === "hello" && f.ok), "server hello");
  const out = server.outgoing();
  const asked = out.secret!("DOCS_TOKEN");
  await until(() => c.frames.some((f) => f.t === "secret"), "secret ask");
  const ask = c.frames.find((f) => f.t === "secret") as { t: "secret"; id: string; name: string };
  expect(ask.name).toBe("DOCS_TOKEN");
  await c.send(encode({ t: "secret", id: ask.id, value: "sekrit" }));
  expect(await asked).toBe("sekrit");
  // A second ask left hanging settles unanswered when the client leaves.
  const hanging = out.secret!("OTHER");
  (await c.ready).end();
  expect(await hanging).toBeUndefined();
});

test("Plan 5: handshake sends history when present, and outgoing.history forwards history frames", async () => {
  const g = fakeGateway();
  const entries = [{ kind: "you" as const, text: "hi" }, { kind: "rho" as const, text: "hello" }];
  g.gw.history = () => entries;
  server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
  const c = client(sock);
  await c.hello();
  await until(() => c.frames.length >= 3, "hello, status, history");
  expect(c.frames[2]).toEqual({ t: "history", entries });

  const out = server.outgoing();
  out.history?.([{ kind: "compacted" }]);
  await until(() => c.frames.length >= 4, "live history frame");
  expect(c.frames[3]).toEqual({ t: "history", entries: [{ kind: "compacted" }] });
});

test("Plan 5: reconnect skips held frames already in replayed history, keeps post() & detached replies, and chunks oversized history", async () => {
  const g = fakeGateway();
  const entries = [
    { kind: "you" as const, text: "work" },
    { kind: "tool" as const, line: "✓ read: a.ts" },
    { kind: "rho" as const, text: "same text" },
  ];
  g.gw.history = () => entries;
  server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });

  const out = server.outgoing();
  await out.progress("1/2: read a.ts");
  await out.detail?.("✓ read: a.ts");
  await out.reply("same text");               // duplicate of replayed attached reply -> skipped
  await out.reply("**bg** (b1e2)\n\nbg done"); // detached reply -> kept
  await out.finishProgress(true);
  server.post("same text");                    // cron post even with identical text -> kept

  const c = client(sock);
  await c.hello();
  await until(() => c.frames.filter((f) => f.t === "reply").length === 2, "deduped reconnect");
  expect(c.frames.slice(2)).toEqual([
    { t: "history", entries },
    { t: "reply", text: "**bg** (b1e2)\n\nbg done" },
    { t: "reply", text: "same text" },
  ]);

  // Oversized history (> 1 MiB total or huge single reply) chunks cleanly below MAX_LINE.
  const huge = Array.from({ length: 12 }, (_, i) => ({ kind: "rho" as const, text: `${i}:${"x".repeat(120_000)}` }));
  const frames = chunkHistory(huge);
  expect(frames.length).toBeGreaterThan(1);
  expect(frames[0]!.append).toBeUndefined();
  expect(frames[1]!.append).toBe(true);
  for (const f of frames) expect(encode(f).length).toBeLessThanOrEqual(MAX_LINE);

  const singleGiant = chunkHistory([{ kind: "rho", text: "y".repeat(2_000_000) }]);
  expect(encode(singleGiant[0]!).length).toBeLessThanOrEqual(MAX_LINE);
  expect((singleGiant[0]!.entries[0] as { text: string }).text).toContain("… (truncated)");
});

describe("audit fixes: concurrent messages, accurate backpressure, streaming UTF-8", () => {
  test("message frame is dispatched without blocking frameChain so secret/approval and /stop arrive mid-run, and errors log", async () => {
    const errors: string[] = [];
    const logs = { debug() {}, info() {}, warn() {}, error: (m: string) => { errors.push(m); }, setLevel() {} };
    const seen: string[] = [];
    let stopSeen = false;
    let releaseRun: ((val: string | undefined) => void) | undefined;
    let firstRun = true;
    const gw: Gateway = {
      async message(_p, o, text) {
        seen.push(text);
        if (text === "/stop") {
          stopSeen = true;
          return;
        }
        if (firstRun) {
          firstRun = false;
          const secret = await o.secret!("TOKEN");
          await o.reply(`got:${secret}`);
          return;
        }
        if (text === "boom") throw new Error("boom error");
      },
      async answerApproval() { return true; },
      complete: () => [],
      commandList: () => [],
      status: () => status("x"),
    };
    void releaseRun;
    server = await listenTui({ path: sock, gateway: gw, place, log: logs });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "handshake");

    // Start long-running command awaiting secret(), then send /stop and secret answer while it's suspended.
    await c.send(encode({ t: "message", text: "/install x" }));
    await until(() => c.frames.some((f) => f.t === "secret"), "secret frame");
    const ask = c.frames.find((f) => f.t === "secret") as { t: "secret"; id: string };
    await c.send(encode({ t: "message", text: "/stop" }));
    await until(() => stopSeen, "/stop reached gateway while first message awaited secret");
    await c.send(encode({ t: "secret", id: ask.id, value: "s3cr3t" }));
    await until(() => c.frames.some((f) => f.t === "reply" && f.text === "got:s3cr3t"), "reply after secret");

    // Async gateway error logs cleanly and does not wedge subsequent frames.
    await c.send(encode({ t: "message", text: "boom" }));
    await until(() => errors.some((e) => e.includes("boom error")), "logged error");
  });

  test("healthy client stays connected past 4 MiB total output and partial writes keep frame boundaries intact", async () => {
    const g = fakeGateway();
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "handshake");
    await c.send(encode({ t: "message", text: "go" }));
    await until(() => g.out() !== undefined, "outgoing");

    // Send 6 MiB in 20 x 64 KiB bursts (exceeding kernel write buffer on each burst -> exercises partial writes & drain),
    // pausing only to let the healthy client read between bursts. Total > 4 MiB must not drop a reading client.
    const payload = "a".repeat(64 * 1024);
    for (let burst = 0; burst < 5; burst++) {
      const target = c.frames.length + 20;
      for (let i = 0; i < 20; i++) await g.out()!.reply(payload);
      await until(() => c.frames.length >= target, `burst ${burst}`);
    }
    expect(server.connected()).toBe(true);
    expect(c.frames.filter((f) => f.t === "reply")).toHaveLength(100);
  }, 30_000);

  test("server decodes UTF-8 split across chunks and enforces MAX_LINE per line rather than on combined batch", async () => {
    const g = fakeGateway();
    const origUmask = process.umask(0o022);
    process.umask(origUmask);
    server = await listenTui({ path: sock, gateway: g.gw, place, log: quiet });
    // Listener preserves caller's umask after creating socket owner-only.
    const afterUmask = process.umask(origUmask);
    expect(afterUmask).toBe(origUmask);
    expect(statSync(sock).mode & 0o777).toBe(0o600);

    const c = client(sock);
    await c.hello();
    await until(() => server!.connected(), "handshake");
    const s = await c.ready;

    // Split a 4-byte emoji (😀 = f0 9f 98 80) across chunk boundaries.
    const raw = Buffer.from(encode({ t: "message", text: "hi 😀 bye" }), "utf8");
    const splitAt = raw.indexOf(0xf0) + 2;
    s.write(raw.subarray(0, splitAt));
    await new Promise((r) => setTimeout(r, 10));
    s.write(raw.subarray(splitAt));
    await until(() => g.messages.length === 1, "split utf8 message");
    expect(g.messages[0]!.text).toBe("hi 😀 bye");

    // 900k partial line + 200k chunk completing line 1 (1,000,000 <= MAX_LINE) and line 2 (100k <= MAX_LINE):
    // combined p.buffered exceeds MAX_LINE before splitting, yet both individual lines are valid.
    const prefix = `{"t":"message","text":"${"z".repeat(900_000)}`;
    for (let pos = 0; pos < prefix.length; ) {
      const w = s.write(prefix.slice(pos, pos + 150_000));
      if (w > 0) pos += w;
      else await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 20));
    const tail = `${"q".repeat(99_000)}"}\n` + encode({ t: "message", text: "y".repeat(100_000) });
    expect(prefix.length + tail.length).toBeGreaterThan(MAX_LINE);
    for (let pos = 0; pos < tail.length; ) {
      const w = s.write(tail.slice(pos));
      if (w > 0) pos += w;
      else await new Promise((r) => setTimeout(r, 2));
    }
    await until(() => g.messages.length === 3, "split-across-chunks messages exceeding MAX_LINE combined");
    expect(g.messages[1]!.text).toBe("z".repeat(900_000) + "q".repeat(99_000));
    expect(g.messages[2]!.text).toBe("y".repeat(100_000));
  });
});
