import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Gateway, Place } from "../../src/gateway/platform.ts";
import { connectTui, ConnectError, type TuiClient } from "../../src/tui/client.ts";
import type { ServerFrame } from "../../src/tui/protocol.ts";
import { encode, MAX_LINE, PROTOCOL_VERSION } from "../../src/tui/protocol.ts";
import { listenTui, type TuiServer } from "../../src/tui/server.ts";

const place: Place = { platform: "tui", key: "tui", title: "tui" };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const gateway: Gateway = { message: async () => {}, answerApproval: async () => true, complete: () => [], commandList: () => [], status: () => ({ model: "p/a", contextTokens: null, contextWindow: null }) };

let dir: string;
let sock: string;
let server: TuiServer | undefined;
let client: TuiClient | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-tuic-"));
  sock = join(dir, "rho.sock");
});
afterEach(async () => {
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function until(cond: () => boolean, label: string) {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

describe("connectTui", () => {
  test("rejects when nothing is listening", async () => {
    await expect(connectTui({ path: sock, onFrame() {}, onClose() {} })).rejects.toBeInstanceOf(ConnectError);
  });

  test("completes the handshake and receives frames in order", async () => {
    server = await listenTui({ path: sock, gateway, place, log: quiet });
    const frames: ServerFrame[] = [];
    client = await connectTui({ path: sock, onFrame: (f) => frames.push(f), onClose() {} });
    expect(client.ready).toBe(true);
    expect(frames[0]).toEqual({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [] });
    await until(() => server!.connected(), "the server to see the handshake");
    client.send({ t: "message", text: "hello" });
    await new Promise((r) => setTimeout(r, 5));
    expect(frames).toHaveLength(2);
  });

  test("a refusal surfaces as a ConnectError with the server's reason", async () => {
    server = await listenTui({ path: sock, gateway, place, log: quiet });
    const first = await connectTui({ path: sock, onFrame() {}, onClose() {} });
    try {
      await expect(connectTui({ path: sock, onFrame() {}, onClose() {} })).rejects.toThrow("another client is connected");
    } finally {
      await first.close();
    }
  });

  test("onClose is called once when the server goes away", async () => {
    const why: (string | undefined)[] = [];
    server = await listenTui({ path: sock, gateway, place, log: quiet });
    client = await connectTui({ path: sock, onFrame() {}, onClose: (w) => why.push(w) });
    await server.close();
    server = undefined;
    await until(() => why.length > 0, "the close notice");
    expect(why[0]).toContain("serve closed the connection");
  });

  test("a malformed frame after the handshake ends the connection with the reason", async () => {
    // A bare listener that answers the handshake, then sends garbage.
    const listener = Bun.listen<undefined>({
      unix: sock,
      socket: {
        data(s, chunk) {
          if (String(chunk).includes("hello")) {
            s.write(encode({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [] }));
            s.write('{"t":"not-a-frame"}\n');
          }
        },
      },
    });
    const why: (string | undefined)[] = [];
    try {
      client = await connectTui({ path: sock, onFrame() {}, onClose: (w) => why.push(w) });
      await until(() => why.length > 0, "the bad-frame notice");
      expect(why[0]).toContain("bad frame from serve");
    } finally {
      listener.stop(true);
    }
  });

  test("decodes UTF-8 split across chunks and applies MAX_LINE per line rather than to the whole batch", async () => {
    let srvSock: import("bun").Socket<undefined> | undefined;
    const listener = Bun.listen<undefined>({
      unix: sock,
      socket: {
        open(s) { srvSock = s; },
        data(s, chunk) {
          if (String(chunk).includes("hello")) {
            s.write(encode({ t: "hello", v: PROTOCOL_VERSION, ok: true, commands: [] }));
          }
        },
      },
    });
    const frames: ServerFrame[] = [];
    const closed: (string | undefined)[] = [];
    try {
      client = await connectTui({ path: sock, onFrame: (f) => frames.push(f), onClose: (w) => closed.push(w) });
      await until(() => srvSock !== undefined && frames.length >= 1, "connected");

      // Split 😀 mid-codepoint across two writes.
      const emojiFrame = Buffer.from(encode({ t: "reply", text: "split 😀 ok" }), "utf8");
      const cut = emojiFrame.indexOf(0xf0) + 1;
      srvSock!.write(emojiFrame.subarray(0, cut));
      await new Promise((r) => setTimeout(r, 10));
      srvSock!.write(emojiFrame.subarray(cut));
      await until(() => frames.some((f) => f.t === "reply" && f.text === "split 😀 ok"), "split utf8 reply");

      // 900k partial line + 200k chunk finishing line 1 + line 2: exceeds MAX_LINE combined before splitting,
      // while each line stays <= MAX_LINE.
      const firstLine = encode({ t: "reply", text: "q".repeat(999_000) });
      const head = firstLine.slice(0, 900_000);
      for (let pos = 0; pos < head.length; ) {
        const w = srvSock!.write(head.slice(pos, pos + 150_000));
        if (w > 0) pos += w;
        else await new Promise((r) => setTimeout(r, 2));
      }
      await new Promise((r) => setTimeout(r, 20));
      const tail = firstLine.slice(900_000) + encode({ t: "reply", text: "r".repeat(100_000) });
      expect(head.length + tail.length).toBeGreaterThan(MAX_LINE);
      for (let pos = 0; pos < tail.length; ) {
        const w = srvSock!.write(tail.slice(pos));
        if (w > 0) pos += w;
        else await new Promise((r) => setTimeout(r, 2));
      }
      await until(() => frames.filter((f) => f.t === "reply").length === 3, "lines exceeding MAX_LINE combined");
      expect(closed).toEqual([]);
    } finally {
      listener.stop(true);
    }
  });
});
