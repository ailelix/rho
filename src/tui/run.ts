/**
 * `rho tui`: the terminal client. It attaches to a running `rho serve` over `<data_dir>/rho.sock`; with no
 * serve running it starts a private gateway in-process for this one terminal — same agent, same place, same
 * session, no Discord and no socket — and says so.
 */
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { placeId, type CommandInfo, type Gateway, type Outgoing, type Place, type Platform } from "../gateway/platform.ts";
import { loadConfig, findConfigFile } from "../config/load.ts";
import { log } from "../log.ts";
import { startGateway, StartupError, type ServeIo } from "../serve.ts";
import { sendFileTool } from "../platforms/discord/send-file.ts";
import { connectTui } from "./client.ts";
import { answerSecret, outgoingOver } from "./server.ts";
import { TUI_PLACE } from "./platform.ts";
import type { ServerFrame } from "./protocol.ts";

/** What the renderer drives: send what the owner typed, answer a prompt, and stop. */
export interface TuiView {
  send(text: string, images?: ImageContent[]): void;
  answer(id: string, choice: "once" | "session" | "always" | "deny"): void;
  /** Answers a secret ask (null = left empty); the value never enters the model's context. */
  answerSecret(id: string, value: string | null): void;
  quit(): void;
  /** The gateway's commands, for the editor's autocomplete; over the socket they arrive with the hello, so read it when used. */
  readonly commands: CommandInfo[];
  /**
   * Receives every frame from now on. The renderer draws `frames` already received and then subscribes:
   * without this, everything after the mount (replies, approvals, progress) never reaches the screen.
   */
  subscribe(fn: (f: ServerFrame) => void): void;
  /** Completions for the command line being typed; `value` is the full argument text the command would receive. */
  complete(text: string): Promise<{ value: string; label: string }[]>;
}

export interface RunTuiOptions {
  logLevel?: string;
  env?: Record<string, string | undefined>;
  /** The renderer; reached only here, so the screen is loaded by `rho tui` and nothing else. */
  render(view: TuiView, frames: ServerFrame[]): Promise<void>;
  stderr?: (line: string) => void;
  /** The private engine's builder; injectable so the fallback is testable without a terminal or a real model. */
  startGateway?(io: ServeIo): Promise<() => Promise<void>>;
  /**
   * Where log lines go while the screen is drawn. Default: `rho.log` beside the config file. Without this,
   * a log line would be written into the middle of the terminal frame.
   */
  onLog?(level: "debug" | "info" | "warn" | "error", line: string): void;
}

/** The private engine's platform: it binds nothing and talks to the renderer in-process. */
class LoopbackPlatform implements Platform {
  readonly name = "tui";
  constructor(private readonly o: { workspace: string; commands: { match(t: string): unknown }; onGateway(g: Gateway): void; out(): Outgoing | undefined }) {}
  async start(gateway: Gateway): Promise<void> { this.o.onGateway(gateway); }
  async stop(): Promise<void> {}
  messageTools(_place: Place, out: Outgoing): ToolDefinition[] { return [sendFileTool(this.o.workspace, out)]; }
  /** The screen reads the same sink the messages go to. */
  outgoing(placeId: string): Outgoing | undefined { return placeId === "tui:tui" ? this.o.out() : undefined; }
}

/**
 * Runs the terminal client. `startServe` is injectable so the private path is testable without a terminal:
 * in production it builds the real gateway with the loopback platform.
 */
export async function runTui(o: RunTuiOptions): Promise<void> {
  // The sink must not outlive the screen: a later log line in this process would vanish into a stale file.
  try {
    await runWithSink(o);
  } finally {
    log.setSink(undefined);
  }
}

async function runWithSink(o: RunTuiOptions): Promise<void> {
  if (o.logLevel) log.setLevel(o.logLevel as Parameters<typeof log.setLevel>[0]);
  const env = o.env ?? process.env;
  const stderr = o.stderr ?? ((l: string) => process.stderr.write(`${l}\n`));
  const configFile = findConfigFile(env, process.execPath);
  const cfg = loadConfig(configFile, env);
  const sock = join(cfg.paths.dataDir, "rho.sock");
  // The screen owns stdout: log lines go beside the config, unless the caller takes them.
  const sink =
    o.onLog ??
    ((_level: "debug" | "info" | "warn" | "error", line: string) => {
      try { appendFileSync(join(dirname(configFile), "rho.log"), `${line}\n`); } catch { /* never break the screen */ }
    });
  log.setSink(sink);

  const frames: ServerFrame[] = [];
  // The gateway's commands arrive with the hello, after the screen may already exist.
  let commands: CommandInfo[] = [];
  let subscribed = false;
  const listeners = new Set<(f: ServerFrame) => void>();
  const emit = (f: ServerFrame) => {
    if (!subscribed) frames.push(f);
    for (const l of listeners) l(f);
  };
  const subscribe = (fn: (f: ServerFrame) => void) => {
    subscribed = true;
    frames.length = 0;
    listeners.add(fn);
  };
  // A completions answer belongs to the request that asked; it is not part of the screen's history.
  const onFrame = (f: ServerFrame) => {
    if (f.t === "hello") commands = f.commands;
    if (f.t === "completions") { for (const l of listeners) l(f); } else emit(f);
  };
  // The screen owns the terminal: a notice during a session goes to the log sink beside the config, like every
  // other line, instead of landing in the middle of the frame.
  const notice = (line: string) => log.warn(line, "tui");
  listeners.add((f) => { if (f.t === "refused") notice(`rho tui: ${f.why}`); });

  try {
    const client = await connectTui({ path: sock, onFrame, onClose: (why) => notice(`rho tui: ${why ?? "disconnected"}`) });
    try {
      await o.render({
        send: (text, images) => client.send({
          t: "message",
          text,
          ...(images?.length
            ? { images: images.flatMap((i) => ("data" in i ? [{ mime: i.mimeType ?? "image/png", data: String(i.data) }] : [])) }
            : {}),
        }),
        answer: (id, choice) => client.send({ t: "approval", id, choice }),
        answerSecret: (id, value) => client.send({ t: "secret", id, value }),
        quit: () => { void client.close(); },
        get commands() { return commands; },
        subscribe,
        complete: (text) => {
          const id = crypto.randomUUID();
          const done = Promise.withResolvers<{ value: string; label: string }[]>();
          const on = (f: ServerFrame) => {
            if (f.t !== "completions" || f.id !== id) return;
            listeners.delete(on);
            done.resolve(f.items);
          };
          listeners.add(on);
          client.send({ t: "complete", id, text });
          return done.promise;
        },
      }, frames);
    } finally {
      await client.close();
    }
    return;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // "Another client is connected" means a serve IS running and someone else holds it. Falling back to a
    // private engine here would put two processes on one data_dir, one session and one rho.db.
    if (/another client is connected|in use by another rho serve/.test(why)) {
      throw new StartupError(`that serve already has a terminal attached (${why})`);
    }
    stderr(`rho tui: no serve running (${why}); starting a private engine`);
  }

  await runPrivate(o, frames, emit, subscribe);
}

/** In-process: one gateway, one place, rendered straight from the Router's Outgoing. */
async function runPrivate(
  o: RunTuiOptions, frames: ServerFrame[], emit: (f: ServerFrame) => void, subscribe: (fn: (f: ServerFrame) => void) => void,
): Promise<void> {
  const env = o.env ?? process.env;
  const cfg = loadConfig(findConfigFile(env, process.execPath), env);
  let gateway: Gateway | undefined;
  const out = outgoingOver(emit, cfg.approval.timeoutSeconds * 1000);
  const io: ServeIo = {
    env,
    exit: (code) => { throw new Error(`rho: exit ${code}`); },
    stderr: o.stderr ?? ((l: string) => process.stderr.write(`${l}\n`)),
    signals: false,
    noPlatforms: true,
    // The private engine binds no socket: the data dir lock keeps a serve (or a second engine) out while it runs.
    noTuiSocket: true,
    createPlatform: () => new LoopbackPlatform({
      workspace: cfg.paths.workDir,
      commands: { match: () => null },
      onGateway: (g) => { gateway = g; },
      out: () => out,
    }),
  };
  let stop: () => Promise<void>;
  try {
    stop = await (o.startGateway ?? startGateway)(io);
  } catch (e) {
    // A private engine that cannot start is a startup error, reported once, not a stack trace.
    throw new StartupError(e instanceof Error ? e.message : String(e));
  }
  try {
    if (!gateway) throw new Error("the private engine did not start");
    const view: TuiView = {
      send: (text, images) => { void gateway!.message(TUI_PLACE, out, text, images); },
      answer: (id, choice) => {
        const gone = () => emit({ t: "settle", id, outcome: "This approval is no longer pending." });
        // The server tells a client whose prompt settled elsewhere; the private engine does the same, and a
        // failed answer must not leave the popup waiting on a prompt nobody can answer.
        void gateway!.answerApproval(id, choice).then((ok) => { if (!ok) gone(); }).catch(gone);
      },
      answerSecret: (id, value) => {
        // The private engine asks through its own outgoing; the answer routes back the same way.
        answerSecret({ t: "secret", id, value });
      },
      quit: () => {},
      commands: gateway.commandList(),
      subscribe,
      complete: async (text) => gateway!.complete(text),
    };
    // No handshake here, so the screen is given the current status and history the way a socket client is.
    emit({ t: "status", view: gateway.status(placeId(TUI_PLACE)) });
    const hist = gateway.history?.(placeId(TUI_PLACE));
    if (hist !== undefined) emit({ t: "history", entries: hist });
    await o.render(view, frames);
  } finally {
    await stop();
  }
  log.info("the private engine stopped", "tui");
}
