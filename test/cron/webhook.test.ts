import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler, type CronTarget } from "../../src/cron/scheduler.ts";
import { CronStore } from "../../src/cron/store.ts";
import { webhookHandler } from "../../src/cron/webhook.ts";
import { newWebhookToken } from "../../src/cron/webhook-token.ts";
import { openDb } from "../../src/store/db.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };
const NOW = new Date("2026-12-01T09:00:00Z");
const TZ = "UTC";

let dir: string;
let db: ReturnType<typeof openDb>;
let store: CronStore;
let target: CronTarget;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rho-webhook-"));
  db = openDb(join(dir, "rho.db"));
  store = new CronStore(db);
  target = { post: async () => ["m-1"] };
});
afterEach(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });

function makeEntry(paused = false, schedule: "webhook" | "cron" = "webhook") {
  const { token, hash } = newWebhookToken();
  const entry = store.add({
    kind: "task",
    body: "handle webhook",
    schedule: schedule === "webhook" ? { kind: "webhook" } : { kind: "cron", expr: "0 9 * * *" },
    place: "discord:dm-1",
    preGrants: [],
    paused,
    timeoutSeconds: 60,
    now: NOW,
    timeZone: TZ,
    ...(schedule === "webhook" ? { webhookTokenHash: hash } : {}),
  });
  return { entry, token };
}

function makeHandler(runTask?: () => Promise<string>) {
  const sched = new Scheduler({
    store,
    target,
    dataDir: dir,
    workspace: dir,
    hiddenEnv: [],
    timeZone: TZ,
    log: quiet,
    now: () => NOW,
    runTask: runTask ?? (async () => "ok"),
  });
  return { sched, handler: webhookHandler({ store, scheduler: sched }) };
}

describe("webhookHandler", () => {
  test("ignores paths not starting with /hook/", async () => {
    const { handler } = makeHandler();
    const res = await handler.handle(new Request("http://localhost/api/ping"), new URL("http://localhost/api/ping"));
    expect(res).toBeUndefined();
  });

  test("202 for each auth form (Bearer, Basic password, and URL-encoded ?token=)", async () => {
    const { entry, token } = makeEntry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let count = 0;
    const { sched, handler } = makeHandler(async () => {
      count++;
      if (count === 1) await gate;
      return "ok";
    });

    // 1. Bearer
    const r1 = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "one",
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(r1?.status).toBe(202);
    expect(await r1!.json()).toMatchObject({ trigger: expect.any(String), queued: 0 });

    // 2. Basic (any username, token as password)
    const basic = Buffer.from(`homeassistant:${token}`, "utf8").toString("base64");
    const r2 = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Basic ${basic}` },
        body: "two",
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(r2?.status).toBe(202);
    expect(await r2!.json()).toMatchObject({ trigger: expect.any(String), queued: 0 });

    // 3. ?token= with URL-encoded characters (encode every char via %XX to exercise percent-decoding)
    const pct = [...token].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0")}`).join("");
    const url3 = new URL(`http://localhost/hook/${entry.id}?token=${pct}`);
    const r3 = await handler.handle(
      new Request(url3.toString(), { method: "POST", body: "three" }),
      url3,
    );
    expect(r3?.status).toBe(202);
    expect(await r3!.json()).toMatchObject({ trigger: expect.any(String), queued: 1 });

    release();
    await new Promise((r) => setTimeout(r, 30));
    await sched.stop();
  });

  test("401 for wrong token, unknown id, prefix id, non-webhook id, and malformed Basic", async () => {
    const { entry, token } = makeEntry();
    const { entry: timed } = makeEntry(false, "cron");
    const { handler } = makeHandler();

    // Wrong token
    const rWrong = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(rWrong?.status).toBe(401);

    // Unknown id
    const rUnknown = await handler.handle(
      new Request("http://localhost/hook/does-not-exist", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      new URL("http://localhost/hook/does-not-exist"),
    );
    expect(rUnknown?.status).toBe(401);

    // Prefix id must not match
    const rPrefix = await handler.handle(
      new Request(`http://localhost/hook/${entry.id.slice(0, 8)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      new URL(`http://localhost/hook/${entry.id.slice(0, 8)}`),
    );
    expect(rPrefix?.status).toBe(401);

    // Non-webhook entry id
    const rTimed = await handler.handle(
      new Request(`http://localhost/hook/${timed.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      }),
      new URL(`http://localhost/hook/${timed.id}`),
    );
    expect(rTimed?.status).toBe(401);

    // Malformed Basic (no colon)
    const noColon = Buffer.from(token, "utf8").toString("base64");
    const rNoColon = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Basic ${noColon}` },
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(rNoColon?.status).toBe(401);

    // Malformed Basic (non-base64 garbage)
    const rBadB64 = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: "Basic !!!not-base64!!!" },
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(rBadB64?.status).toBe(401);
  });

  test("405 for GET", async () => {
    const { entry, token } = makeEntry();
    const { handler } = makeHandler();
    const res = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}` },
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(res?.status).toBe(405);
  });

  test("409 paused with the right token stores nothing", async () => {
    const { entry, token } = makeEntry(true);
    const { handler } = makeHandler();
    const res = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "hi",
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(res?.status).toBe(409);
    expect(await res!.json()).toEqual({ error: "paused" });
    expect(store.history({ entryId: entry.id })).toEqual([]);
  });

  test("413 for 65537 bytes (both streamed and Content-Length), 202 for 65536 bytes", async () => {
    const { entry, token } = makeEntry();
    const { sched, handler } = makeHandler();

    const exact = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "a".repeat(65536),
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(exact?.status).toBe(202);

    // Streamed body without Content-Length exceeding 65536 bytes
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array(40000).fill(97));
        c.enqueue(new Uint8Array(25537).fill(97));
        c.close();
      },
    });
    const tooBig = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: stream,
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(tooBig?.status).toBe(413);

    // Content-Length header over limit
    const withCl = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Length": "65537" },
        body: "x",
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(withCl?.status).toBe(413);

    await new Promise((r) => setTimeout(r, 20));
    await sched.stop();
  });

  test("415 for invalid UTF-8", async () => {
    const { entry, token } = makeEntry();
    const { handler } = makeHandler();
    const res = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: new Uint8Array([0xff, 0xfe, 0x00, 0x01]),
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(res?.status).toBe(415);
  });

  test("429 when full and queued counts waiting", async () => {
    const { entry, token } = makeEntry();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let count = 0;
    const { sched, handler } = makeHandler(async () => {
      count++;
      if (count === 1) await gate;
      return "ok";
    });

    // 1 running + 20 waiting
    for (let i = 0; i < 21; i++) {
      const r = await handler.handle(
        new Request(`http://localhost/hook/${entry.id}`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: `ev-${i}`,
        }),
        new URL(`http://localhost/hook/${entry.id}`),
      );
      expect(r?.status).toBe(202);
      const body = (await r!.json()) as { queued: number };
      expect(body.queued).toBe(i === 0 ? 0 : i - 1);
    }

    const overflow = await handler.handle(
      new Request(`http://localhost/hook/${entry.id}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: "overflow",
      }),
      new URL(`http://localhost/hook/${entry.id}`),
    );
    expect(overflow?.status).toBe(429);

    release();
    await new Promise((r) => setTimeout(r, 80));
    await sched.stop();
  });
});
