/**
 * The `rho tui` side of the socket: connect, handshake, stream frames, forward what the owner types.
 * It knows nothing about rendering — `screen/app.ts` does that — and imports nothing from pi-tui.
 */
import type { Socket } from "bun";
import { encode, isFrameError, MAX_LINE, parseServerFrame, PROTOCOL_VERSION, type ClientFrame, type ServerFrame } from "./protocol.ts";

export interface TuiClient {
  /** Sends one frame; after `close()` it is dropped silently. */
  send(frame: ClientFrame): void;
  close(): Promise<void>;
  /** Whether the server accepted the handshake. */
  readonly ready: boolean;
}

export interface ConnectOptions {
  path: string;
  onFrame(frame: ServerFrame): void;
  onClose(why?: string): void;
}

export class ConnectError extends Error {}

/**
 * Connects and completes the handshake. Rejects when the socket is missing or refuses us, so the caller can
 * fall back to a private engine; after it resolves the connection is the owner's view of the gateway.
 */
export async function connectTui(o: ConnectOptions): Promise<TuiClient> {
  const decoder = new TextDecoder();
  let buffered = "";
  let closed = false;
  let ready = false;
  let socket: Socket<undefined> | undefined;

  const client: TuiClient = {
    get ready() { return ready; },
    send(frame) {
      if (closed || !socket) return;
      try { socket.write(encode(frame)); } catch { /* the server went away; onClose reports it */ }
    },
    async close() {
      if (closed) return;
      closed = true;
      try { socket?.write(encode({ t: "bye" })); } catch { /* already gone */ }
      try { socket?.end(); } catch { /* already gone */ }
    },
  };

  const connected = Promise.withResolvers<void>();
  const handshake = Promise.withResolvers<void>();

  try {
    socket = await Bun.connect<undefined>({
      unix: o.path,
      socket: {
        open(s) {
          socket = s;
          connected.resolve();
          s.write(encode({ t: "hello", v: PROTOCOL_VERSION }));
        },
        data(_s, chunk) {
          buffered += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
          for (;;) {
            const nl = buffered.indexOf("\n");
            if (nl < 0) break;
            const line = buffered.slice(0, nl);
            buffered = buffered.slice(nl + 1);
            if (line.length > MAX_LINE) {
              closed = true;
              const why = `serve sent an oversized line (${line.length} bytes)`;
              if (!ready) handshake.reject(new ConnectError(why));
              else o.onClose(why);
              return;
            }
            const frame = parseServerFrame(line);
            if (isFrameError(frame)) {
              closed = true;
              const why = `rho tui: bad frame from serve: ${frame.error}`;
              // Before the handshake the connection has no owner yet; after it, the view hears why it ended.
              if (!ready) handshake.reject(new ConnectError(why));
              else o.onClose(why);
              return;
            }
            if (!ready) {
              if (frame.t === "refused") {
                closed = true;
                handshake.reject(new ConnectError(frame.why));
                return;
              }
              if (frame.t !== "hello") continue;
              ready = true;
              handshake.resolve();
              o.onFrame(frame);
              continue;
            }
            o.onFrame(frame);
          }
          if (buffered.length > MAX_LINE) {
            closed = true;
            const why = `serve sent an oversized line (${buffered.length} bytes without a newline)`;
            if (!ready) handshake.reject(new ConnectError(why));
            else o.onClose(why);
            return;
          }
        },
        close() {
          const wasClosed = closed;
          closed = true;
          if (!ready) handshake.reject(new ConnectError("the server closed the connection during the handshake"));
          if (!wasClosed) o.onClose("serve closed the connection");
        },
        error(_s, error) {
          if (!ready) handshake.reject(new ConnectError(error.message));
        },
      },
    });
  } catch (e) {
    throw new ConnectError(e instanceof Error ? e.message : String(e));
  }

  await connected.promise;
  await handshake.promise;
  return client;
}
