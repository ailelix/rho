import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandRegistry, coreCommands } from "../../../src/gateway/commands.ts";
import type { Gateway, Outgoing, Place } from "../../../src/gateway/platform.ts";
import { checkMatrixVersions, loginWithPassword } from "../../../src/platforms/matrix/api.ts";
import { MatrixPlatform } from "../../../src/platforms/matrix/platform.ts";
import { readMatrixState, writeMatrixState } from "../../../src/platforms/matrix/state.ts";

let dir: string;
let server: ReturnType<typeof Bun.serve> | null = null;
/** The platform a test started through `harness()`; stopped before the fake homeserver goes away. */
let running: MatrixPlatform | null = null;

interface RecordedReq {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}

function startFakeHomeserver() {
  const reqs: RecordedReq[] = [];
  let eventSeq = 1;
  let syncCount = 0;
  let uploadTooLargeOnce = false;
  const syncQueue: Record<string, unknown>[] = [];
  let notifySync: (() => void) | null = null;
  const accountData = new Map<string, Record<string, unknown>>();
  const joinedMembers = new Map<string, string[]>([
    ["!ops:ex", ["@rho:ex", "@owner:ex", "@other:ex"]],
  ]);

  const srv = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname;

      if (path === "/_matrix/client/versions") {
        return Response.json({ versions: ["v1.11"] });
      }
      if (path === "/_matrix/client/v3/login" && req.method === "POST") {
        const body = (await req.json()) as { password?: string; identifier?: { user?: string } };
        if (body.password !== "secret-pass") {
          return Response.json({ errcode: "M_FORBIDDEN", error: "bad password" }, { status: 403 });
        }
        return Response.json({ access_token: "MX_TOKEN", user_id: "@rho:ex", device_id: "DEV42" });
      }

      if (path.startsWith("/_matrix/client/v1/media/download/ex/legacy1")) {
        reqs.push({ method: req.method, path });
        return new Response("not found", { status: 404 });
      }
      if (path.startsWith("/_matrix/media/v3/download/ex/legacy1")) {
        reqs.push({ method: req.method, path });
        return new Response("LEGACY_FILE_DATA");
      }
      if (path.startsWith("/_matrix/client/v1/media/download/ex/authimg")) {
        reqs.push({ method: req.method, path });
        return new Response("PNG_BYTES");
      }
      if (path.startsWith("/_matrix/media/v3/upload")) {
        const bytes = await req.arrayBuffer();
        reqs.push({ method: req.method, path, body: { length: bytes.byteLength, filename: url.searchParams.get("filename") } });
        if (uploadTooLargeOnce) {
          uploadTooLargeOnce = false;
          return Response.json({ errcode: "M_TOO_LARGE", error: "too big" }, { status: 413 });
        }
        return Response.json({ content_uri: "mxc://ex/uploaded1" });
      }

      let body: Record<string, unknown> | undefined;
      if (req.method !== "GET") {
        body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
      }
      reqs.push({ method: req.method, path, ...(body ? { body } : {}) });

      if (path === "/_matrix/client/v3/account/whoami") {
        return Response.json({ user_id: "@rho:ex", device_id: "DEV42" });
      }
      if (path.includes("/profile/") && path.endsWith("/displayname")) {
        return Response.json({ displayname: "rho" });
      }
      if (path.startsWith("/_matrix/client/v3/directory/room/")) {
        const alias = decodeURIComponent(path.slice("/_matrix/client/v3/directory/room/".length));
        if (alias === "#ops:ex") return Response.json({ room_id: "!ops:ex" });
        return Response.json({ errcode: "M_NOT_FOUND", error: "no alias" }, { status: 404 });
      }
      if (path === "/_matrix/client/v3/sync") {
        syncCount++;
        const since = url.searchParams.get("since");
        if (!since) {
          return Response.json({
            next_batch: "batch_init",
            rooms: {
              join: {
                "!ops:ex": {
                  state: { events: [{ type: "m.room.name", state_key: "", content: { name: "Ops" } }] },
                  timeline: { events: [] },
                },
              },
            },
          });
        }
        if (syncQueue.length === 0) {
          await new Promise<void>((r) => {
            const t = setTimeout(() => { notifySync = null; r(); }, 40);
            notifySync = () => { clearTimeout(t); notifySync = null; r(); };
          });
        }
        const next = syncQueue.shift();
        if (next) return Response.json({ next_batch: `batch_${syncCount}`, ...next });
        return Response.json({ next_batch: `batch_${syncCount}`, rooms: {} });
      }
      if (path.startsWith("/_matrix/client/v3/join/")) {
        const roomId = decodeURIComponent(path.slice("/_matrix/client/v3/join/".length));
        joinedMembers.set(roomId, ["@rho:ex", "@owner:ex"]);
        return Response.json({ room_id: roomId });
      }
      if (path.endsWith("/leave")) {
        return Response.json({});
      }
      if (path.includes("/send/")) {
        return Response.json({ event_id: `$ev_${eventSeq++}` });
      }
      if (path.includes("/redact/")) {
        return Response.json({ event_id: `$red_${eventSeq++}` });
      }
      if (path.includes("/typing/")) {
        return Response.json({});
      }
      if (path.includes("/account_data/")) {
        const type = path.split("/account_data/")[1]!;
        if (req.method === "GET") {
          const val = accountData.get(type);
          if (!val) return Response.json({ errcode: "M_NOT_FOUND", error: "none" }, { status: 404 });
          return Response.json(val);
        }
        accountData.set(type, body ?? {});
        return Response.json({});
      }
      if (path === "/_matrix/client/v3/createRoom") {
        joinedMembers.set("!created_dm:ex", ["@rho:ex", "@owner:ex"]);
        return Response.json({ room_id: "!created_dm:ex" });
      }
      if (path.endsWith("/joined_members")) {
        const roomId = decodeURIComponent(path.split("/rooms/")[1]!.split("/joined_members")[0]!);
        const list = joinedMembers.get(roomId) ?? [];
        return Response.json({ joined: Object.fromEntries(list.map((id) => [id, {}])) });
      }

      return Response.json({ errcode: "M_UNRECOGNIZED", error: `unhandled ${path}` }, { status: 404 });
    },
  });

  return {
    server: srv,
    homeserver: srv.url.toString().replace(/\/$/, ""),
    reqs,
    accountData,
    setUploadTooLargeOnce: () => { uploadTooLargeOnce = true; },
    pushSync: (batch: Record<string, unknown>) => {
      syncQueue.push(batch);
      notifySync?.();
    },
  };
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "rho-mx-")); });
afterEach(async () => {
  await running?.stop();
  running = null;
  server?.stop(true);
  server = null;
  rmSync(dir, { recursive: true, force: true });
});

type Received = { place: Place; text: string; images?: unknown[]; quoted?: string; out: Outgoing };

/** A started MatrixPlatform against the fake homeserver, with a recording gateway. */
async function harness(extraOpts: { transcribe?: (a: { bytes: Uint8Array; name: string; mimeType?: string }) => Promise<string> } = {}) {
  const fake = startFakeHomeserver();
  server = fake.server;
  const commands = new CommandRegistry();
  for (const c of coreCommands()) commands.register(c);
  const dataDir = join(dir, "data");
  const inbox = join(dir, "workspace", "inbox");
  const received: Received[] = [];
  const finished: boolean[] = [];
  const approvals: { id: string; choice: string }[] = [];
  const gateway: Gateway = {
    message: async (place, out, text, images, quoted) => {
      const finish = out.finishProgress;
      out.finishProgress = async (ok) => { finished.push(ok); await finish(ok); };
      received.push({ place, text, images, quoted, out });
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
  const plat = new MatrixPlatform(
    { homeserver: fake.homeserver, accessTokenEnv: "MATRIX_ACCESS_TOKEN", accessToken: "MX_TOKEN", ownerId: "@owner:ex", rooms: ["#ops:ex"], homeChannel: "dm" },
    { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
    commands,
    inbox,
    dataDir,
    { byMessageId: (id) => cronByMsg.get(id) },
    { syncTimeoutMs: 50, backoffBaseMs: 20, backoffMaxMs: 40, ...extraOpts },
  );
  await plat.start(gateway);
  running = plat;
  let n = 0;
  /** Feeds one batch with the given timeline events in one joined room. */
  const timeline = (roomId: string, events: Record<string, unknown>[], extra: Record<string, unknown> = {}) =>
    plat.processSyncBatch({ next_batch: `t${++n}`, rooms: { join: { [roomId]: { timeline: { events }, ...extra } } } } as never);
  /** One owner text message in the #ops:ex room, returning what the gateway got. */
  const opsMessage = async (body: string) => {
    const before = received.length;
    await timeline("!ops:ex", [{ type: "m.room.message", event_id: `$o${++n}`, sender: "@owner:ex", content: { msgtype: "m.text", body } }]);
    expect(received.length).toBe(before + 1);
    return received.at(-1)!;
  };
  return { fake, plat, commands, received, finished, approvals, cronByMsg, dataDir, timeline, opsMessage };
}

const sentMessages = (fake: ReturnType<typeof startFakeHomeserver>) => fake.reqs.filter((r) => r.path.includes("/send/m.room.message/"));

describe("MatrixPlatform", () => {
  test("the setup helpers check versions and log in with a password", async () => {
    const fake = startFakeHomeserver();
    server = fake.server;
    expect((await checkMatrixVersions(fake.homeserver)).versions).toEqual(["v1.11"]);
    expect(await loginWithPassword(fake.homeserver, "@rho:ex", "secret-pass")).toEqual({ accessToken: "MX_TOKEN", userId: "@rho:ex", deviceId: "DEV42" });
  });

  test("the first start stores the sync token, user and device without replaying history", async () => {
    const { dataDir } = await harness();
    const st = readMatrixState(dataDir);
    expect(st.userId).toBe("@rho:ex");
    expect(st.deviceId).toBe("DEV42");
    expect(st.nextBatch).toBe("batch_init");
  });

  test("home_channel = dm creates one unencrypted direct room, records it, and reuses it", async () => {
    const { fake, plat, dataDir } = await harness();
    expect(await plat.homePlace()).toBe("matrix:dm-!created_dm:ex");
    const createReq = fake.reqs.find((r) => r.path === "/_matrix/client/v3/createRoom")!;
    expect(createReq.body?.is_direct).toBe(true);
    expect(createReq.body?.initial_state).toBeUndefined(); // no m.room.encryption: unencrypted
    expect((fake.accountData.get("m.direct") as Record<string, string[]>)["@owner:ex"]).toContain("!created_dm:ex");
    expect(readMatrixState(dataDir).dmRoomId).toBe("!created_dm:ex");
    expect(await plat.homePlace()).toBe("matrix:dm-!created_dm:ex");
    expect(fake.reqs.filter((r) => r.path === "/_matrix/client/v3/createRoom")).toHaveLength(1);
  });

  test("an invite from the owner is joined; anyone else's is left", async () => {
    const { fake, plat } = await harness();
    const invite = (sender: string) => ({ invite_state: { events: [{ type: "m.room.member", sender, state_key: "@rho:ex", content: { membership: "invite" } }] } });
    await plat.processSyncBatch({ next_batch: "b2", rooms: { invite: { "!from_owner:ex": invite("@owner:ex"), "!from_spam:ex": invite("@spam:ex") } } } as never);
    expect(fake.reqs.some((r) => r.path === `/_matrix/client/v3/join/${encodeURIComponent("!from_owner:ex")}`)).toBe(true);
    expect(fake.reqs.some((r) => r.path === `/_matrix/client/v3/rooms/${encodeURIComponent("!from_spam:ex")}/leave`)).toBe(true);
  });

  test("an encrypted room gets the notice once and is never answered", async () => {
    const { fake, received, timeline } = await harness();
    await timeline("!enc:ex", [
      { type: "m.room.encrypted", event_id: "$e1", sender: "@owner:ex", content: {} },
      { type: "m.room.encrypted", event_id: "$e2", sender: "@owner:ex", content: {} },
    ], { state: { events: [{ type: "m.room.encryption", state_key: "", content: { algorithm: "m.megolm.v1.aes-sha2" } }] } });
    const notices = fake.reqs.filter((r) => r.path.includes(encodeURIComponent("!enc:ex")) && r.body?.msgtype === "m.notice");
    expect(notices).toHaveLength(1);
    expect(String(notices[0]!.body?.body)).toContain("end-to-end encrypted");
    expect(received).toHaveLength(0);
  });

  test("a thread is its own place: the reply fallback is stripped, ! commands become / commands, and the answer goes into the thread as HTML", async () => {
    const { fake, received, timeline } = await harness();
    await timeline("!ops:ex", [{
      type: "m.room.message", event_id: "$t_msg1", sender: "@owner:ex",
      content: { msgtype: "m.text", body: "> <@rho:ex> prev\n\n!status", "m.relates_to": { rel_type: "m.thread", event_id: "$root99" } },
    }]);
    expect(received[0]!.place).toEqual({ platform: "matrix", key: "thread-!ops:ex/$root99", title: "thread in Ops" });
    expect(received[0]!.text).toBe("/status");
    expect(received[0]!.out.secret).toBeUndefined(); // no masked input on Matrix (Q13)
    await received[0]!.out.reply("**All green**");
    const reply = sentMessages(fake).at(-1)!;
    expect(reply.body?.formatted_body).toBe("<p><strong>All green</strong></p>");
    expect((reply.body?.["m.relates_to"] as Record<string, unknown>)?.rel_type).toBe("m.thread");
  });

  test("an unrelated command does not reset an active run's progress", async () => {
    const h = await harness();
    h.commands.register({ name: "context", aliases: [], usage: "", description: "Context", run: async () => "context" });
    const active = await h.opsMessage("start");
    await active.out.progress("turn 1");
    await h.opsMessage("/context");
    await active.out.progress("turn 2");
    await active.out.finishProgress(false);
    expect(sentMessages(h.fake).filter((call) => call.body?.body === "turn 2")).toHaveLength(0);
  });

  test("/skill leaves the real run's progress open", async () => {
    const h = await harness();
    h.commands.register({ name: "skill", aliases: [], usage: "<name> [task]", description: "Run a skill", run: async () => {} });
    await h.opsMessage("/skill alpha go");
    expect(h.finished).toEqual([]);
  });

  test("an image becomes an image and a file goes to the inbox, through authenticated media with the v3 fallback", async () => {
    const { fake, received, timeline } = await harness();
    await timeline("!ops:ex", [
      { type: "m.room.message", event_id: "$img1", sender: "@owner:ex", content: { msgtype: "m.image", body: "shot.png", url: "mxc://ex/authimg", info: { mimetype: "image/png" } } },
      { type: "m.room.message", event_id: "$file1", sender: "@owner:ex", content: { msgtype: "m.file", body: "old.txt", url: "mxc://ex/legacy1", info: { mimetype: "text/plain" } } },
    ]);
    expect(received[0]!.images).toHaveLength(1);
    expect(received[1]!.text).toContain("[Attachment saved:");
    expect(fake.reqs.some((r) => r.path === "/_matrix/client/v1/media/download/ex/legacy1")).toBe(true);
    expect(fake.reqs.some((r) => r.path === "/_matrix/media/v3/download/ex/legacy1")).toBe(true);
  });

  test("a bare !model answers with the numbered list", async () => {
    const { fake, plat, timeline } = await harness();
    await plat.homePlace(); // makes !created_dm:ex the owner's DM
    await timeline("!created_dm:ex", [{ type: "m.room.message", event_id: "$m1", sender: "@owner:ex", content: { msgtype: "m.text", body: "!model" } }]);
    expect(String(sentMessages(fake).at(-1)!.body?.body)).toContain("1. `openai/gpt-5`");
  });

  test("reaction approvals: the choices are pre-reacted; only the owner's reaction on the prompt answers; settle edits and redacts", async () => {
    const { fake, approvals, timeline, opsMessage } = await harness();
    const { out } = await opsMessage("hi");
    const handle = await out.approval({ id: "ap-mx", tool: "bash", detail: "rm -rf build", reasons: ["delete"], alwaysRules: ["Bash(rm*)"], choices: ["once", "always", "deny"] });
    const preReacts = fake.reqs.filter((r) => r.path.includes("/send/m.reaction/"));
    expect(preReacts.map((r) => (r.body?.["m.relates_to"] as { key: string }).key)).toEqual(["✅", "♾️", "❌"]);
    const promptEvId = (preReacts[0]!.body?.["m.relates_to"] as { event_id: string }).event_id;
    const react = (id: string, sender: string, event_id: string, key: string) =>
      ({ type: "m.reaction", event_id: id, sender, content: { "m.relates_to": { rel_type: "m.annotation", event_id, key } } });
    await timeline("!ops:ex", [
      react("$r1", "@other:ex", promptEvId, "✅"), // someone else
      react("$r2", "@owner:ex", "$unknown", "✅"), // not a prompt
      react("$r3", "@owner:ex", promptEvId, "♾"), // the owner, without the variation selector
    ]);
    expect(approvals).toEqual([{ id: "ap-mx", choice: "always" }]);
    await handle.settle("✅ Always allowed.");
    const edit = sentMessages(fake).at(-1)!;
    expect((edit.body?.["m.relates_to"] as { rel_type: string }).rel_type).toBe("m.replace");
    expect(String(edit.body?.body).startsWith("* ")).toBe(true);
    expect(fake.reqs.filter((r) => r.path.includes("/redact/"))).toHaveLength(3);
  });

  test("replying to a cron post quotes its output", async () => {
    const { plat, received, cronByMsg, timeline } = await harness();
    const cronIds = await plat.post("matrix:room-!ops:ex", "Cron result");
    expect(cronIds).toHaveLength(1);
    cronByMsg.set(cronIds[0]!, { output: "Cron result" });
    await timeline("!ops:ex", [{
      type: "m.room.message", event_id: "$cr_rep", sender: "@owner:ex",
      content: { msgtype: "m.text", body: "why?", "m.relates_to": { "m.in_reply_to": { event_id: cronIds[0]! } } },
    }]);
    expect(received.at(-1)!.quoted).toBe("Cron result");
  });

  test("an upload over the server's limit is reported as text instead of throwing", async () => {
    const { fake, opsMessage } = await harness();
    const { out } = await opsMessage("hi");
    const f = join(dir, "big.bin");
    writeFileSync(f, "DATA");
    fake.setUploadTooLargeOnce();
    await out.attach(f);
    expect(String(sentMessages(fake).at(-1)!.body?.body)).toContain("upload limit");
  });

  test("sync loop dispatches handlers concurrently so a later m.reaction batch unblocks a command awaiting approval", async () => {
    const fake = startFakeHomeserver();
    server = fake.server;

    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);

    const dataDir = join(dir, "data-live");
    const inbox = join(dir, "workspace", "inbox");
    const pending = new Map<string, (choice: string) => void>();
    const commandDone = Promise.withResolvers<string>();
    const gateway: Gateway = {
      message: async (_place, out, text) => {
        if (text !== "/install demo") return;
        const handle = await out.approval({
          id: "ap-mx-live",
          tool: "install",
          detail: "Install demo?",
          reasons: ["Continue installing?"],
          alwaysRules: [],
          choices: ["once", "deny"],
        });
        const choice = await new Promise<string>((resolve) => pending.set("ap-mx-live", resolve));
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

    const plat = new MatrixPlatform(
      { homeserver: fake.homeserver, accessTokenEnv: "MATRIX_ACCESS_TOKEN", accessToken: "MX_TOKEN", ownerId: "@owner:ex", rooms: ["#ops:ex"] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      inbox,
      dataDir,
      undefined,
      { syncTimeoutMs: 50, backoffBaseMs: 20, backoffMaxMs: 40, stopDrainTimeoutMs: 200 },
    );

    await plat.start(gateway);
    try {
      // Batch 1: command that posts an approval prompt and blocks until answered.
      fake.pushSync({
        rooms: {
          join: {
            "!ops:ex": {
              timeline: {
                events: [
                  { type: "m.room.message", event_id: "$cmd1", sender: "@owner:ex", content: { msgtype: "m.text", body: "!install demo" } },
                ],
              },
            },
          },
        },
      });

      // Wait until the approval prompt & its pre-reactions are posted and nextBatch persisted.
      let promptEventId: string | undefined;
      for (let i = 0; i < 200; i++) {
        const preReact = fake.reqs.find(
          (r) => r.path.includes("/send/m.reaction/") && (r.body?.["m.relates_to"] as { key?: string } | undefined)?.key === "✅",
        );
        if (preReact && readMatrixState(dataDir).nextBatch !== "batch_init") {
          promptEventId = (preReact.body?.["m.relates_to"] as { event_id?: string }).event_id;
          break;
        }
        await Bun.sleep(5);
      }
      expect(promptEventId).toBeDefined();
      expect(readMatrixState(dataDir).nextBatch).not.toBe("batch_init");

      // Batch 2 (later /sync): owner reacts ✅ to the approval prompt.
      fake.pushSync({
        rooms: {
          join: {
            "!ops:ex": {
              timeline: {
                events: [
                  {
                    type: "m.reaction",
                    event_id: "$owner_react1",
                    sender: "@owner:ex",
                    content: { "m.relates_to": { rel_type: "m.annotation", event_id: promptEventId!, key: "✅" } },
                  },
                ],
              },
            },
          },
        },
      });

      const outcome = await Promise.race([
        commandDone.promise,
        Bun.sleep(2000).then(() => "TIMED_OUT"),
      ]);
      expect(outcome).toBe("once");
      expect(fake.reqs.some((r) => r.path.includes("/send/m.room.message/") && r.body?.body === "done:once")).toBe(true);
    } finally {
      await plat.stop();
    }
  });

  test("stop() returns promptly even while an in-flight handler is still waiting", async () => {
    const fake = startFakeHomeserver();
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

    const plat = new MatrixPlatform(
      { homeserver: fake.homeserver, accessTokenEnv: "MATRIX_ACCESS_TOKEN", accessToken: "MX_TOKEN", ownerId: "@owner:ex", rooms: ["#ops:ex"] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      join(dir, "data-stop"),
      undefined,
      { syncTimeoutMs: 50, backoffBaseMs: 20, backoffMaxMs: 40, stopDrainTimeoutMs: 120 },
    );

    await plat.start(gateway);
    try {
      fake.pushSync({
        rooms: {
          join: {
            "!ops:ex": {
              timeline: {
                events: [
                  { type: "m.room.message", event_id: "$stuck1", sender: "@owner:ex", content: { msgtype: "m.text", body: "rho: stuck" } },
                ],
              },
            },
          },
        },
      });
      await started.promise;

      const t0 = Date.now();
      await plat.stop();
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeLessThan(1000);
    } finally {
      release.resolve();
    }
  });

  test("restart with saved nextBatch still runs state sync to rebuild room names, membership, and encryption", async () => {
    const fake = startFakeHomeserver();
    server = fake.server;
    const dataDir = join(dir, "data-restart");
    writeMatrixState(dataDir, { nextBatch: "saved_batch_9", deviceId: "DEV42" });

    const received: Place[] = [];
    const commands = new CommandRegistry();
    for (const c of coreCommands()) commands.register(c);
    const plat = new MatrixPlatform(
      { homeserver: fake.homeserver, accessTokenEnv: "MATRIX_ACCESS_TOKEN", accessToken: "MX_TOKEN", ownerId: "@owner:ex", rooms: ["#ops:ex"] },
      { maxTurns: 10, maxMinutes: 5, progressEvery: 5, progress: "default", cleanupProgress: false, busyInput: "steer", autoResume: true },
      commands,
      join(dir, "workspace", "inbox"),
      dataDir,
      undefined,
      { syncTimeoutMs: 50, backoffBaseMs: 20, backoffMaxMs: 40, stopDrainTimeoutMs: 120 },
    );
    await plat.start({
      message: async (p) => { received.push(p); },
      answerApproval: async () => false,
      complete: () => [],
      commandList: () => [],
      status: () => ({ model: "openai/gpt-5", contextTokens: null, contextWindow: null }),
    });
    try {
      fake.pushSync({
        rooms: {
          join: {
            "!ops:ex": {
              timeline: {
                events: [{ type: "m.room.message", event_id: "$r1", sender: "@owner:ex", content: { msgtype: "m.text", body: "rho: ping" } }],
              },
            },
          },
        },
      });
      for (let i = 0; i < 100 && received.length === 0; i++) await Bun.sleep(10);
      expect(received[0]?.title).toBe("Ops");
      expect(readMatrixState(dataDir).nextBatch).not.toBe("batch_init");
    } finally {
      await plat.stop();
    }
  });

  test("ignores timeline/non-state encryption or name spoofing and requires 2 joined members in DM rooms", async () => {
    const { fake, plat, received, timeline } = await harness();

    // Non-owner m.room.encrypted and state-like timeline events without proper state_key do not encrypt or rename !ops:ex
    await timeline("!ops:ex", [
      { type: "m.room.encrypted", event_id: "$fakeenc", sender: "@other:ex", content: {} },
      { type: "m.room.name", event_id: "$fakename", sender: "@other:ex", content: { name: "Hijacked" } },
      { type: "m.room.encryption", event_id: "$fakeencstate", sender: "@other:ex", content: { algorithm: "m.megolm.v1.aes-sha2" } },
      { type: "m.room.message", event_id: "$real1", sender: "@owner:ex", content: { msgtype: "m.text", body: "rho: status check" } },
    ]);
    expect(received.at(-1)?.place.title).toBe("Ops");
    expect(received.at(-1)?.text).toContain("status check");

    // DM candidate with only 1 member in account data is rejected, forcing creation of a clean 2-member DM
    const fakeAccountDataRes = await fetch(`${fake.homeserver}/_matrix/client/v3/user/${encodeURIComponent("@rho:ex")}/account_data/m.direct`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: "Bearer MX_TOKEN" },
      body: JSON.stringify({ "@owner:ex": ["!ops:ex"] }), // !ops:ex has 3 members in fake homeserver
    });
    expect(fakeAccountDataRes.ok).toBe(true);
    const dm = await plat.homePlace();
    expect(dm).toBe("matrix:dm-!created_dm:ex");
  });

  test("m.audio with org.matrix.msc3245.voice is transcribed while ordinary m.audio is not", async () => {
    const transcribed: string[] = [];
    const { received, timeline } = await harness({
      transcribe: async (a) => {
        transcribed.push(a.name);
        return "matrix voice";
      },
    });
    await timeline("!ops:ex", [
      {
        type: "m.room.message",
        event_id: "$voice1",
        sender: "@owner:ex",
        content: {
          msgtype: "m.audio",
          body: "voice.ogg",
          url: "mxc://ex/authimg",
          info: { mimetype: "audio/ogg" },
          "org.matrix.msc3245.voice": {},
        },
      },
      {
        type: "m.room.message",
        event_id: "$audio1",
        sender: "@owner:ex",
        content: {
          msgtype: "m.audio",
          body: "music.mp3",
          url: "mxc://ex/authimg",
          info: { mimetype: "audio/mpeg" },
        },
      },
    ]);
    expect(transcribed).toEqual(["voice.ogg"]);
    expect(received[0]!.text).toContain("[Attachment saved:");
    expect(received[0]!.text).toContain("[Voice message] matrix voice");
    expect(received[1]!.text).toContain("[Attachment saved:");
    expect(received[1]!.text).not.toContain("[Voice message]");
  });
});
