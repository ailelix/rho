/**
 * The local socket `<data_dir>/rho.sock`: one client at a time, newline-delimited JSON both ways.
 * A connected client is a place on the gateway — its lines become messages, the gateway's replies become frames.
 * Writes never stall a run: frames go into a bounded queue, and a client that falls behind is disconnected.
 */
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { Socket } from "bun";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { Gateway, Outgoing, Place } from "../gateway/platform.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import type { HistoryEntry } from "../gateway/history.ts";
import { encode, isFrameError, MAX_LINE, parseClientFrame, PROTOCOL_VERSION, type ClientFrame, type ServerFrame } from "./protocol.ts";

const HANDSHAKE_MS = 5000;
const MAX_QUEUED = 256;
/** Frames produced while no client is connected, kept for the next handshake; the oldest go first. */
const MAX_HELD = 256;
/** Leave generous headroom under MAX_LINE so JSON-encoded history batches never abort the socket. */
const MAX_HISTORY_FRAME_CHARS = 768 * 1024;
const MAX_ENTRY_TEXT_CHARS = 256 * 1024;

function capHistoryEntry(entry: HistoryEntry): HistoryEntry {
  if (entry.kind === "compacted" || entry.kind === "event") return entry;
  if (entry.kind === "tool") {
    return entry.line.length > MAX_ENTRY_TEXT_CHARS ? { kind: "tool", line: `${entry.line.slice(0, MAX_ENTRY_TEXT_CHARS - 1)}…` } : entry;
  }
  if (entry.text.length > MAX_ENTRY_TEXT_CHARS) {
    return { ...entry, text: `${entry.text.slice(0, MAX_ENTRY_TEXT_CHARS)}\n… (truncated)` };
  }
  return entry;
}

/** Splits history entries across `history` frames so every line stays strictly under `MAX_LINE`. */
export function chunkHistory(entries: HistoryEntry[]): Extract<ServerFrame, { t: "history" }>[] {
  if (entries.length === 0) return [{ t: "history", entries: [] }];
  const frames: Extract<ServerFrame, { t: "history" }>[] = [];
  let batch: HistoryEntry[] = [];
  const make = (chunk: HistoryEntry[], append: boolean): Extract<ServerFrame, { t: "history" }> =>
    append ? { t: "history", entries: chunk, append: true } : { t: "history", entries: chunk };
  for (const raw of entries) {
    const entry = capHistoryEntry(raw);
    const append = frames.length > 0;
    const candidate = [...batch, entry];
    if (batch.length > 0 && encode(make(candidate, append)).length > MAX_HISTORY_FRAME_CHARS) {
      frames.push(make(batch, append));
      batch = [entry];
    } else {
      batch = candidate;
    }
  }
  if (batch.length > 0) frames.push(make(batch, frames.length > 0));
  return frames;
}
/** Bytes queued for one client that the socket buffer has not accepted yet. */
const MAX_INFLIGHT_BYTES = 4 * 1024 * 1024;

export interface TuiServerOptions {
  /** The socket file, `<data_dir>/rho.sock`. */
  path: string;
  gateway: Gateway;
  place: Place;
  log?: Logger;
  /** `[approval] timeout_seconds` in ms: an unanswered secret ask resolves undefined after it. */
  secretTimeoutMs?: number | (() => number);
  /** Schedules the handshake deadline; injectable so tests need not wait 5 s. */
  after?(fn: () => void, ms: number): () => void;
}

export interface TuiServer {
  readonly path: string;
  /** Whether a client has completed the handshake. */
  connected(): boolean;
  /** Sends text as a reply frame, or holds it until a client connects; always returns one id. */
  post(text: string): string[];
  /** An Outgoing whose frames go to the connected client, or are held while nobody is connected. */
  outgoing(): Outgoing;
  /** Closes the listener and the client, and removes the socket file. */
  close(): Promise<void>;
}

/** One connected client: its unterminated line buffer, its queued frames, and whether it finished the handshake. */
interface Peer {
  socket: Socket<undefined>;
  decoder: TextDecoder;
  buffered: string;
  queue: Uint8Array[];
  /** Bytes currently waiting in `queue` because the socket write buffer could not accept them yet. */
  pendingBytes: number;
  helloReceived: boolean;
  ready: boolean;
  closed: boolean;
  /** Serializes inbound frames so an async hello completes before subsequent pipelined frames run. */
  frameChain: Promise<void>;
}

/** A pending secret ask: the server resolves it when the client answers or the socket closes. */
const pendingSecrets = new Map<string, (value: string | undefined) => void>();

/** The one Outgoing shape: every frame the gateway produces, over whatever sink. Shared with the private engine. */
export const outgoingOver = (send: (frame: ServerFrame) => void, timeoutMs?: number | (() => number)): Outgoing => ({
  reply: async (text) => send({ t: "reply", text }),
  typing: async () => {},
  progress: async (line) => send({ t: "progress", line }),
  detail: async (line) => send({ t: "detail", line }),
  finishProgress: async (ok) => send({ t: "finishProgress", ok }),
  ack: async (kind) => send({ t: "ack", kind }),
  attach: async (path, caption) => send(caption === undefined ? { t: "attach", path } : { t: "attach", path, caption }),
  approval: async (view) => {
    send({ t: "approval", view });
    return { settle: async (outcome) => send({ t: "settle", id: view.id, outcome }) };
  },
  status: (view) => send({ t: "status", view }),
  history: (entries) => { for (const f of chunkHistory(entries)) send(f); },
  secret: (name, signal) => {
    if (signal?.aborted) return Promise.resolve(undefined);
    const id = crypto.randomUUID();
    const done = Promise.withResolvers<string | undefined>();
    pendingSecrets.set(id, done.resolve);
    const onAbort = () => done.resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    const ms = typeof timeoutMs === "function" ? timeoutMs() : timeoutMs;
    send({ t: "secret", id, name, ...(ms !== undefined ? { timeoutMs: ms } : {}) });
    const timer = ms === undefined ? undefined : setTimeout(() => done.resolve(undefined), ms);
    return done.promise.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      pendingSecrets.delete(id);
    });
  },
});

/** A client's secret answer reaches the pending ask, if there is one. */
export function answerSecret(frame: { t: "secret"; id: string; value: string | null }): boolean {
  const resolve = pendingSecrets.get(frame.id);
  if (!resolve) return false;
  resolve(frame.value === null ? undefined : frame.value);
  return true;
}

/** The socket closed: every pending secret settles unanswered rather than hanging. */
export function failSecrets(): void {
  for (const resolve of pendingSecrets.values()) resolve(undefined);
  pendingSecrets.clear();
}

/** Whether a unix socket accepts a connection, i.e. a live server is behind it. */
function isAlive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      resolve(alive);
    };
    void Bun.connect<undefined>({
      unix: path,
      socket: { open(s) { done(true); try { s.end(); } catch { /* gone */ } }, error() { done(false); }, data() {} },
    }).catch(() => done(false));
  });
}

/** Base64 image frames become the image content the Router's vision path already takes. */
const toImages = (images: { mime: string; data: string }[] | undefined): ImageContent[] | undefined =>
  images?.length ? images.map((i) => ({ type: "image", data: i.data, mimeType: i.mime })) : undefined;

export async function listenTui(o: TuiServerOptions): Promise<TuiServer> {
  const log: Logger = o.log ?? defaultLog;
  const after = o.after ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
  const ctx = `${o.place.platform}:${o.place.key}`;
  let peer: Peer | undefined;
  const held: { frame: ServerFrame; fromPost: boolean }[] = [];
  let overflowWarned = false;
  /** Prompts sent and not yet settled: a client that reconnects is shown them again rather than left waiting. */
  const pending = new Map<string, ServerFrame>();

  // A socket file left by a crashed serve would make listen fail, but one that still answers belongs to a live
  // serve: unlinking that would silently cut its terminal off.
  if (existsSync(o.path)) {
    if (await isAlive(o.path)) {
      throw new Error(`${o.path} is in use by another rho serve`);
    }
    unlinkSync(o.path);
  }

  function writeNow(p: Peer, frame: ServerFrame): void {
    try { p.socket.write(encode(frame)); } catch { /* the client is already gone */ }
  }

  function drop(p: Peer, why?: string): void {
    if (p.closed) return;
    p.closed = true;
    if (why) writeNow(p, { t: "refused", why });
    try { p.socket.end(); } catch { /* already gone */ }
    if (peer === p) { peer = undefined; failSecrets(); }
    if (why) log.info(`tui client refused: ${why}`, ctx);
    else log.info("tui client disconnected", ctx);
  }

  function send(p: Peer, frame: ServerFrame): void {
    if (p.closed) return;
    const bytes = Buffer.from(encode(frame), "utf8");
    p.queue.push(bytes);
    p.pendingBytes += bytes.byteLength;
    flush(p);
    if (!p.closed && (p.queue.length > MAX_QUEUED || p.pendingBytes > MAX_INFLIGHT_BYTES)) {
      log.warn(`tui client fell behind (${p.queue.length} frames, ${p.pendingBytes} bytes pending); disconnecting it`, ctx);
      drop(p, "the client fell behind");
    }
  }

  /**
   * Writes queued frames until the socket's buffer is full. Partial writes keep the unwritten remainder
   * at the head of the queue; `drain` resumes flushing when the buffer opens up again.
   */
  function flush(p: Peer): void {
    while (!p.closed && p.queue.length > 0) {
      const head = p.queue[0]!;
      let written: number;
      try {
        written = p.socket.write(head);
      } catch (e) {
        log.warn(`could not write to the tui client: ${(e as Error).message}`, ctx);
        drop(p);
        return;
      }
      if (written === 0) return;   // the buffer is full; drain() calls flush again
      if (written < head.byteLength) {
        p.queue[0] = head.subarray(written);
        p.pendingBytes -= written;
        return;
      }
      p.pendingBytes -= head.byteLength;
      p.queue.shift();
    }
  }

  /** Sent when a client is ready; otherwise held (256 at most, oldest out first, one warning per overflow). */
  function sendOrHold(frame: ServerFrame, fromPost = false): void {
    // A status is a snapshot, not history: the handshake sends the current one, so none is held for later.
    if (frame.t === "status" && !(peer?.ready && !peer.closed)) return;
    // A secret ask nobody can answer resolves undefined at once; holding it would hang the install
    // until a client that may never come.
    if (frame.t === "secret" && !(peer?.ready && !peer.closed)) {
      const resolve = pendingSecrets.get(frame.id);
      if (resolve) resolve(undefined);
      return;
    }
    if (frame.t === "approval") pending.set(frame.view.id, frame);
    else if (frame.t === "settle") pending.delete(frame.id);
    if (peer?.ready && !peer.closed) {
      send(peer, frame);
      return;
    }
    held.push({ frame, fromPost });
    if (held.length > MAX_HELD) {
      held.shift();
      if (!overflowWarned) {
        overflowWarned = true;
        log.warn(`no tui client is connected and ${MAX_HELD} frames are held; dropping the oldest`, ctx);
      }
    }
  }

  const outgoing = (): Outgoing => outgoingOver((f) => sendOrHold(f, false), o.secretTimeoutMs);

  async function handle(p: Peer, frame: ClientFrame): Promise<void> {
    switch (frame.t) {
      case "hello": {
        if (frame.v !== PROTOCOL_VERSION) {
          drop(p, `this rho speaks protocol ${PROTOCOL_VERSION}`);
          return;
        }
        p.helloReceived = true;
        const hist = await o.gateway.history?.(ctx);
        if (p.closed || peer !== p) return;
        p.ready = true;
        send(p, { t: "hello", v: PROTOCOL_VERSION, ok: true, commands: o.gateway.commandList() });
        send(p, { t: "status", view: o.gateway.status(ctx) });
        if (hist !== undefined) for (const f of chunkHistory(hist)) send(p, f);
        overflowWarned = false;
        const flushed = held.splice(0);
        const sentPending = new Set<ServerFrame>();
        for (const f of pending.values()) {
          if (!flushed.some((h) => h.frame === f)) { send(p, f); sentPending.add(f); }
        }
        // When session history already replayed the persisted run from disk, skip duplicate attached
        // progress/detail/reply frames in `held`, while keeping cron post() and detached/system outputs.
        const histTools = hist ? new Set(hist.filter((e) => e.kind === "tool").map((e) => e.line)) : undefined;
        const histReplies = hist ? new Set(hist.filter((e) => e.kind === "rho").map((e) => e.text)) : undefined;
        for (const item of flushed) {
          const f = item.frame;
          if (sentPending.has(f)) continue;
          if (hist && !item.fromPost) {
            if (f.t === "progress" || f.t === "finishProgress" || f.t === "ack") continue;
            if (f.t === "detail" && histTools!.has(f.line)) continue;
            if (f.t === "reply" && histReplies!.has(f.text)) continue;
          }
          send(p, f);
        }
        return;
      }
      case "complete":
        if (p.ready) send(p, { t: "completions", id: frame.id, items: o.gateway.complete(frame.text) });
        return;
      case "bye":
        drop(p);
        return;
      case "message":
        // Dispatch without awaiting in frameChain so approval/secret answers and /stop reach the gateway while a run or /install waits.
        if (p.ready) {
          void o.gateway.message(o.place, outgoing(), frame.text, toImages(frame.images)).catch((e) => {
            log.error(`tui message failed: ${(e as Error).message}`, ctx);
          });
        }
        return;
      case "approval":
        if (p.ready && !(await o.gateway.answerApproval(frame.id, frame.choice))) {
          send(p, { t: "settle", id: frame.id, outcome: "This approval is no longer pending." });
        }
        return;
      case "secret":
        // An answer to a secret ask; a stale id (the ask timed out) is simply dropped.
        if (p.ready) answerSecret(frame);
        return;
    }
  }

  const prevUmask = process.umask(0o177);
  let listener: ReturnType<typeof Bun.listen<undefined>>;
  try {
    listener = Bun.listen<undefined>({
      unix: o.path,
      socket: {
        open(socket) {
          if (peer) {
            // One client. The second learns why and goes away, rather than queueing behind the first.
            const refused: Peer = {
              socket,
              decoder: new TextDecoder(),
              buffered: "",
              queue: [],
              pendingBytes: 0,
              helloReceived: false,
              ready: false,
              closed: false,
              frameChain: Promise.resolve(),
            };
            writeNow(refused, { t: "refused", why: "another client is connected" });
            try { socket.end(); } catch { /* gone */ }
            return;
          }
          const p: Peer = {
            socket,
            decoder: new TextDecoder(),
            buffered: "",
            queue: [],
            pendingBytes: 0,
            helloReceived: false,
            ready: false,
            closed: false,
            frameChain: Promise.resolve(),
          };
          peer = p;
          after(() => { if (!p.helloReceived) drop(p, "no hello within 5 seconds"); }, HANDSHAKE_MS);
        },
        data(socket, chunk) {
          const p = peer;
          if (!p || p.socket !== socket) return;
          p.buffered += typeof chunk === "string" ? chunk : p.decoder.decode(chunk, { stream: true });
          for (;;) {
            const nl = p.buffered.indexOf("\n");
            if (nl < 0) break;
            const line = p.buffered.slice(0, nl);
            p.buffered = p.buffered.slice(nl + 1);
            if (line.length > MAX_LINE) {
              log.warn(`tui client sent an oversized line; disconnecting it`, ctx);
              drop(p, "the line was too long");
              return;
            }
            const frame = parseClientFrame(line);
            if (isFrameError(frame)) {
              log.warn(`bad frame from the tui client: ${frame.error}`, ctx);
              drop(p, `bad frame: ${frame.error}`);
              return;
            }
            p.frameChain = p.frameChain
              .then(() => handle(p, frame))
              .catch((e) => log.error(`tui frame failed: ${(e as Error).message}`, ctx));
          }
          // Enforce MAX_LINE on the unterminated remainder as well so a client that never sends \n cannot grow memory unboundedly.
          if (p.buffered.length > MAX_LINE) {
            log.warn(`tui client sent an oversized line; disconnecting it`, ctx);
            drop(p, "the line was too long");
            return;
          }
        },
        close(socket) {
          const p = peer;
          if (p && p.socket === socket) {
            p.closed = true;
            peer = undefined;
            // A secret ask nobody can answer any more settles unanswered, rather than hanging.
            failSecrets();
            // What the run produces from here is held for the next client.
            log.info("tui client disconnected", ctx);
          }
        },
        drain(socket) {
          const p = peer;
          if (p && p.socket === socket) {
            flush(p);
          }
        },
        error(_socket, error) {
          log.warn(`tui socket error: ${error.message}`, ctx);
        },
      },
    });
  } finally {
    process.umask(prevUmask);
  }

  try {
    chmodSync(o.path, 0o600);
  } catch (e) {
    listener.stop(true);
    try { unlinkSync(o.path); } catch { /* already gone */ }
    throw new Error(`could not set ${o.path} to 0600: ${(e as Error).message}`);
  }

  return {
    path: o.path,
    connected: () => peer?.ready === true,
    post(text) {
      sendOrHold({ t: "reply", text }, true);
      return [crypto.randomUUID()];
    },
    outgoing,
    async close() {
      failSecrets();
      if (peer) drop(peer);
      listener.stop(true);
      try { unlinkSync(o.path); } catch { /* already gone */ }
    },
  };
}
