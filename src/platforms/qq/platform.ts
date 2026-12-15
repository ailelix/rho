import { basename, dirname, extname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ApiError,
  MediaFileType,
  QQBot,
  type MessageResponse,
  type QQBotEventMap,
  type QQBotInboundMessage,
  type QQBotOptions,
  type ReplyTarget,
} from "@tencent-connect/qqbot-nodejs";
import type { RhoConfig } from "../../config/load.ts";
import type { QqConfig } from "../../config/platforms.ts";
import { isRunCommand, type CommandRegistry } from "../../gateway/commands.ts";
import { placeId, type Gateway, type Outgoing, type Place, type Platform } from "../../gateway/platform.ts";
import { log } from "../../log.ts";
import { approvalText, FULL_DETAIL_MAX_MESSAGES, fullDetailMessages } from "../shared/approval-text.ts";
import { ingestAttachments, type IncomingAttachment, type TranscribeAudio } from "../shared/attachments.ts";
import { normalizeCommand } from "../shared/command-text.ts";
import { formatModelList } from "../shared/model-list.ts";
import { sendFileTool } from "../shared/send-file.ts";
import { planReply } from "../shared/split.ts";
import {
  cleanQqText,
  EventDeduper,
  isQqAttachmentUrl,
  isQqOwner,
  messageDedupeKey,
  parsePlaceId,
  placeKey,
  placeTitle,
  qqMessageScene,
  shouldHandleMessage,
  type QqScene,
} from "./listen.ts";

const QQ_INTENTS_GROUP_AND_C2C = 1 << 25;
const QQ_TEXT_LIMIT = 2000;
const QQ_IMAGE_LIMIT = 20 * 1024 * 1024;
const QQ_DOWNLOAD_LIMIT = 100 * 1024 * 1024;
const ATTACHMENT_FETCH_TIMEOUT_MS = 30_000;
const PASSIVE_REPLY_LIMIT = 4;
const PASSIVE_REPLY_TTL_MS = 60 * 60_000;
const TYPING_SECONDS = 60;
const START_TIMEOUT_MS = 15_000;
const STOP_DRAIN_TIMEOUT_MS = 3000;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The SDK facade surface used by rho; a fake can exercise the adapter without QQ credentials or network I/O. */
export interface QqBotClient {
  on<K extends keyof QQBotEventMap>(event: K, handler: QQBotEventMap[K]): QqBotClient;
  off<K extends keyof QQBotEventMap>(event: K, handler: QQBotEventMap[K]): QqBotClient;
  start: QQBot["start"];
  stop: QQBot["stop"];
  sendText: QQBot["sendText"];
  sendMarkdown: QQBot["sendMarkdown"];
  sendMedia: QQBot["sendMedia"];
  sendTyping: QQBot["sendTyping"];
}

export interface QqPlatformOptions {
  botFactory?: (options: QQBotOptions) => QqBotClient;
  fetch?: typeof fetch;
  dataDir?: string;
  transcribe?: TranscribeAudio;
  now?: () => number;
  connectTimeoutMs?: number;
  stopDrainTimeoutMs?: number;
  botStopTimeoutMs?: number;
  attachmentLimitBytes?: number;
  attachmentFetchTimeoutMs?: number;
}

type QqRunHandlers = {
  ready: QQBotEventMap["ready"];
  resumed: QQBotEventMap["resumed"];
  error: QQBotEventMap["error"];
  message: QQBotEventMap["message"];
};

interface QqRunState {
  generation: number;
  controller: AbortController;
  ready: boolean;
  stopping: boolean;
  run: Promise<void> | null;
  resolveReady: (() => void) | null;
  rejectReady: ((e: Error) => void) | null;
  handlers: QqRunHandlers | null;
}

export class QqPlatform implements Platform {
  readonly name = "qq";
  private readonly bot: QqBotClient;
  private gateway: Gateway | null = null;
  private generation = 0;
  private activeRun: QqRunState | null = null;
  private readonly deduper = new EventDeduper(1000);
  private readonly ignoredSenderDiagnostics = new EventDeduper(500);
  private readonly inFlight = new Set<Promise<void>>();
  private readonly fetchFn: typeof fetch;
  private readonly transcribe: TranscribeAudio | undefined;
  private readonly connectTimeoutMs: number;
  private readonly stopDrainTimeoutMs: number;
  private readonly botStopTimeoutMs: number;
  private readonly attachmentLimitBytes: number;
  private readonly attachmentFetchTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    private readonly cfg: Omit<QqConfig, "enabled" | "appSecret"> & { appSecret: string },
    _runs: RhoConfig["runs"],
    private readonly commands: CommandRegistry,
    private readonly inbox: string,
    private readonly cron?: { byMessageId(id: string): { output: string } | undefined },
    options: QqPlatformOptions = {},
  ) {
    // The SDK owns token acquisition/refresh and a single resumable shard. Text approvals do not need interactions.
    this.bot = (options.botFactory ?? ((o: QQBotOptions) => new QQBot(o)))({
      appId: cfg.appId,
      appSecret: cfg.appSecret,
      intents: QQ_INTENTS_GROUP_AND_C2C,
      tokenPrefetch: "sync",
    });
    this.fetchFn = options.fetch ?? fetch;
    this.transcribe = options.transcribe;
    this.connectTimeoutMs = options.connectTimeoutMs ?? START_TIMEOUT_MS;
    this.stopDrainTimeoutMs = options.stopDrainTimeoutMs ?? STOP_DRAIN_TIMEOUT_MS;
    this.botStopTimeoutMs = options.botStopTimeoutMs ?? STOP_DRAIN_TIMEOUT_MS;
    this.attachmentLimitBytes = options.attachmentLimitBytes ?? QQ_DOWNLOAD_LIMIT;
    this.attachmentFetchTimeoutMs = options.attachmentFetchTimeoutMs ?? ATTACHMENT_FETCH_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
  }

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
    const state: QqRunState = {
      generation: ++this.generation,
      controller: new AbortController(),
      ready: false,
      stopping: false,
      run: null,
      resolveReady: null,
      rejectReady: null,
      handlers: null,
    };
    this.activeRun = state;
    const current = () => this.activeRun === state && state.generation === this.generation;
    const reportable = () => current() || state.stopping;
    const ready = Promise.withResolvers<void>();
    state.resolveReady = ready.resolve;
    state.rejectReady = ready.reject;

    const handlers: QqRunHandlers = {
      ready: () => { if (current()) state.resolveReady?.(); },
      resumed: () => { if (current() && state.ready) log.info("gateway resumed", "qq"); },
      error: (error) => {
        if (!current()) return;
        if (!state.ready) state.rejectReady?.(error);
        else log.warn(`gateway error: ${errMsg(error)}`, "qq");
      },
      message: (_ctx, msg) => {
        if (!current()) return;
        const p = this.handleMessage(msg).catch((e) => {
          if (current()) log.error(`message handler failed: ${errMsg(e)}`, "qq");
        });
        this.track(p);
      },
    };
    state.handlers = handlers;
    this.bot.on("ready", handlers.ready);
    this.bot.on("resumed", handlers.resumed);
    this.bot.on("error", handlers.error);
    this.bot.on("message", handlers.message);

    // QQBot.start blocks for the life of the shard; readiness is its READY event, not start()'s return.
    const run = Promise.resolve().then(() => this.bot.start(state.controller.signal));
    state.run = run;
    // This rejection handler stays attached even after cleanup stops waiting for a broken transport.
    void run.then(
      () => {
        if (!reportable() || (state.stopping && state.ready)) return;
        if (!state.ready) state.rejectReady?.(new Error("QQ gateway stopped before READY"));
        else log.warn("gateway stopped", "qq");
      },
      (e: unknown) => {
        if (!reportable() || (state.stopping && state.ready)) return;
        if (!state.ready) state.rejectReady?.(e instanceof Error ? e : new Error(String(e)));
        else log.error(`gateway failed: ${errMsg(e)}`, "qq");
      },
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = Promise.withResolvers<void>();
    timer = setTimeout(() => timeout.reject(new Error("QQ gateway connection timed out waiting for READY")), this.connectTimeoutMs);
    timer.unref?.();
    try {
      await Promise.race([ready.promise, timeout.promise]);
      if (!current()) throw new Error("QQ platform stopped during startup");
      state.ready = true;
      state.resolveReady = null;
      state.rejectReady = null;
      log.info(`connected for app ${this.cfg.appId}`, "qq");
      if (!this.cfg.ownerId) {
        log.warn(
          "platforms.qq.owner_id is not set, so rho answers no one on QQ; message the bot and copy the user_openid logged below",
          "qq",
        );
      }
    } catch (e) {
      if (current()) await this.retireRun(state);
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  private detachRunHandlers(state: QqRunState): void {
    const handlers = state.handlers;
    if (!handlers) return;
    this.bot.off("ready", handlers.ready);
    this.bot.off("resumed", handlers.resumed);
    this.bot.off("error", handlers.error);
    this.bot.off("message", handlers.message);
    state.handlers = null;
  }

  private async waitForBotRun(run: Promise<void>): Promise<void> {
    const cleanup = Promise.withResolvers<void>();
    const timer = setTimeout(cleanup.resolve, this.botStopTimeoutMs);
    timer.unref?.();
    await Promise.race([run, cleanup.promise]);
    clearTimeout(timer);
  }

  private async retireRun(state: QqRunState): Promise<void> {
    if (this.activeRun === state) this.activeRun = null;
    const run = state.run;
    state.rejectReady?.(new Error("QQ platform stopped before READY"));
    this.detachRunHandlers(state);
    state.controller.abort();
    this.bot.stop();
    state.resolveReady = null;
    state.rejectReady = null;
    if (run) await this.waitForBotRun(run);
  }

  async stop(): Promise<void> {
    const state = this.activeRun;
    if (state) {
      state.stopping = true;
      try {
        await this.retireRun(state);
      } finally {
        state.stopping = false;
      }
    }
    await this.drainInFlight();
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.then(
      () => this.inFlight.delete(p),
      () => this.inFlight.delete(p),
    );
  }

  private async drainInFlight(): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.stopDrainTimeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled([...this.inFlight]), timeout]);
    clearTimeout(timer);
  }

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(dirname(this.inbox), out)];
  }

  async homePlace(): Promise<string | undefined> {
    const home = this.cfg.homeChannel;
    if (!home) return undefined;
    if (home !== "dm") return `qq:group-${home}`;
    return this.cfg.ownerId ? `qq:dm-${this.cfg.ownerId}` : undefined;
  }

  async post(place: string, text: string): Promise<string[]> {
    const target = parsePlaceId(place);
    if (!target) {
      log.warn(`cannot post to ${place}: invalid qq place`, "qq");
      return [];
    }
    try {
      return await this.sendReplyPlan(target, text);
    } catch (e) {
      if (e instanceof ApiError && (e.httpStatus === 403 || e.httpStatus === 404)) {
        log.warn(`cannot post to ${place}: QQ rejected the place (${e.httpStatus})`, "qq");
        return [];
      }
      throw e;
    }
  }

  outgoing(place: string): Outgoing | undefined {
    const target = parsePlaceId(place);
    return target ? this.targetOutgoing(target) : undefined;
  }

  private addResponseIds(ids: string[], response: MessageResponse | undefined): void {
    if (!response) return;
    if (response.id) ids.push(response.id);
    const ref = response.ext_info?.ref_idx;
    if (ref && ref !== response.id) ids.push(ref);
  }

  /**
   * C2C text goes out as QQ markdown (checked live on a quick-create bot: headings, emphasis, code, lists, quotes
   * and tables render). Group markdown is unverified, so groups keep plain text.
   */
  private sendText(target: ReplyTarget, text: string): Promise<MessageResponse> {
    return target.scope === "c2c" ? this.bot.sendMarkdown(target, text) : this.bot.sendText(target, text);
  }

  private async sendReplyPlan(target: ReplyTarget, text: string, reserve: () => ReplyTarget = () => target): Promise<string[]> {
    if (!text.trim()) return [];
    const plan = planReply(text, { limit: QQ_TEXT_LIMIT, maxMessages: 4 });
    const ids: string[] = [];
    for (const chunk of plan.messages) {
      this.addResponseIds(ids, await this.sendText(reserve(), chunk));
    }
    if (plan.file) {
      const { message } = await this.bot.sendMedia({
        target: reserve(),
        fileType: MediaFileType.FILE,
        buffer: Buffer.from(plan.file.content, "utf8"),
        fileName: plan.file.name,
      });
      this.addResponseIds(ids, message);
    }
    return ids;
  }

  private targetOutgoing(target: ReplyTarget, sourceTimestamp?: string): Outgoing {
    const proactive: ReplyTarget = { scope: target.scope, targetId: target.targetId };
    const timestamp = sourceTimestamp === undefined ? Number.NaN : Date.parse(sourceTimestamp);
    let passiveReservations = 0;
    let typed = false;
    const passiveOpen = (): boolean => {
      if (sourceTimestamp === undefined) return false;
      const elapsed = Math.max(0, this.now() - timestamp); // Future timestamps cannot expire early.
      return passiveReservations < PASSIVE_REPLY_LIMIT &&
        Number.isFinite(timestamp) && Number.isFinite(elapsed) && elapsed < PASSIVE_REPLY_TTL_MS;
    };
    // Reservation is synchronous and per inbound Outgoing, so interleaved sends share one exact quota.
    const reserve = (): ReplyTarget => {
      if (sourceTimestamp === undefined) return target;
      if (!passiveOpen()) return proactive;
      passiveReservations++;
      return target;
    };
    return {
      reply: async (text) => { await this.sendReplyPlan(target, text, reserve); },
      // The router repeats typing every few seconds; each QQ input notice spends a passive reply, so only the
      // first one is sent, and never proactively, where it would spend the owner's daily proactive quota.
      typing: async () => {
        if (target.scope !== "c2c" || typed || !passiveOpen()) return;
        typed = true;
        await this.bot.sendTyping(reserve(), TYPING_SECONDS).catch((e) => log.debug(`typing failed: ${errMsg(e)}`, "qq"));
      },
      // QQ has no edit requirement here; silent progress avoids consuming passive replies or spamming groups.
      progress: async () => {},
      finishProgress: async () => {},
      ack: async () => {},
      attach: async (filePath, caption) => {
        await this.bot.sendMedia({
          target: reserve(),
          fileType: mediaTypeFor(filePath),
          localPath: filePath,
          fileName: basename(filePath),
          ...(caption?.trim() ? { content: caption } : {}),
        });
      },
      approval: async (view) => {
        if (view.fullDetail !== undefined) {
          const chunks = fullDetailMessages(view.fullDetail, QQ_TEXT_LIMIT - 100);
          if (chunks.length <= FULL_DETAIL_MAX_MESSAGES) {
            for (const chunk of chunks) await this.sendText(reserve(), chunk);
          } else {
            await this.bot.sendMedia({
              target: reserve(),
              fileType: MediaFileType.FILE,
              buffer: Buffer.from(view.fullDetail, "utf8"),
              fileName: "install-list.txt",
              content: "Full list attached.",
            });
          }
        }
        const options = {
          limit: QQ_TEXT_LIMIT - 100,
          hint: "Reply with `/approval [once|session|always] [<id>]`, or `/deny [<id>]`.",
        };
        await this.sendText(reserve(), approvalText(view, undefined, options));
        return {
          settle: async (outcome) => {
            await this.sendText(reserve(), approvalText(view, outcome, options));
          },
        };
      },
      // No `secret`: QQ has no masked secret-input surface whose contents can be kept out of the model.
    };
  }

  private async readAttachmentBody(res: Response): Promise<Buffer> {
    const advertised = Number(res.headers.get("content-length"));
    if (Number.isFinite(advertised) && advertised > this.attachmentLimitBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error("QQ attachment exceeds the download limit");
    }
    if (!res.body) {
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > this.attachmentLimitBytes) throw new Error("QQ attachment exceeds the download limit");
      return bytes;
    }

    const reader = res.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > this.attachmentLimitBytes) {
          await reader.cancel().catch(() => {});
          throw new Error("QQ attachment exceeds the download limit");
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      }
    } finally {
      reader.releaseLock();
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  }

  private async downloadAttachment(rawUrl: string, image: boolean): Promise<Buffer> {
    if (!isQqAttachmentUrl(rawUrl)) throw new Error("unsafe QQ attachment URL");
    const url = new URL(rawUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.attachmentFetchTimeoutMs);
    try {
      const res = await this.fetchFn(url.href, { redirect: "error", signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const contentType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (contentType === "text/html" || contentType === "application/xhtml+xml") {
        await res.body?.cancel().catch(() => {});
        throw new Error("QQ attachment download returned HTML instead of a file");
      }
      const bytes = await this.readAttachmentBody(res);
      const prefix = bytes.subarray(0, 1024).toString("utf8").trimStart().toLowerCase();
      if (prefix.startsWith("<!doctype html") || prefix.startsWith("<html")) {
        throw new Error("QQ attachment body was HTML despite its declared content type");
      }
      if ((image || contentType.startsWith("image/")) && !hasOfficialImageMagic(bytes)) {
        throw new Error("QQ image attachment was not a valid JPEG, PNG, or GIF");
      }
      return bytes;
    } finally {
      clearTimeout(timer);
    }
  }

  private extractAttachments(msg: QQBotInboundMessage): IncomingAttachment[] {
    return (msg.attachments ?? []).map((a, index) => {
      const contentType = a.content_type?.toLowerCase() ?? "";
      const voice = contentType === "voice" || contentType.startsWith("audio/") ||
        contentType.includes("silk") || contentType.includes("amr") || Boolean(a.voice_wav_url);
      const wav = voice && Boolean(a.voice_wav_url);
      const url = wav ? a.voice_wav_url! : a.url;
      const fallbackName = voice ? `voice-${msg.messageId}.${wav ? "wav" : "silk"}` : `attachment-${msg.messageId}-${index}`;
      const mimeType = wav ? "audio/wav" : contentType === "voice" ? "audio/silk" : a.content_type || undefined;
      const skipReason = a.size !== undefined && a.size > this.attachmentLimitBytes
        ? "over QQ's attachment download limit"
        : !isQqAttachmentUrl(url) ? "unsafe or invalid QQ attachment URL" : undefined;
      return {
        name: a.filename || fallbackName,
        ...(mimeType ? { mimeType } : {}),
        ...(a.size !== undefined ? { size: a.size } : {}),
        ...(voice ? { voice: true } : {}),
        ...(skipReason ? { skipReason } : {}),
        fetch: () => this.downloadAttachment(url, contentType.startsWith("image/")),
      };
    });
  }

  private reportNonOwner(scene: QqScene): void {
    const key = `${scene.scope}:${scene.senderId}`;
    if (this.ignoredSenderDiagnostics.isDuplicate(key)) return;
    if (scene.scope === "c2c") {
      log.info(
        `ignored C2C message from non-owner user_openid=${scene.senderId}; configure platforms.qq.owner_id to allow this sender`,
        "qq",
      );
    } else {
      log.info(
        `ignored group message from non-owner member_openid=${scene.senderId} in group_openid=${scene.targetId}; ` +
          "configure platforms.qq.group_owner_ids for the sender and platforms.qq.groups for the group as needed",
        "qq",
      );
    }
  }

  /** Exposed for deterministic adapter tests; live events are tracked and drained through onBotMessage. */
  async handleMessage(msg: QQBotInboundMessage): Promise<void> {
    if (!this.gateway) return;
    const scene = qqMessageScene(msg);
    if (!scene || scene.fromBot) return;
    if (!isQqOwner(scene, this.cfg)) {
      this.reportNonOwner(scene);
      return;
    }

    const cleaned = normalizeCommand(cleanQqText(msg.content ?? "", this.cfg.appId), { prefixes: ["/"] });
    const matched = this.commands.match(cleaned);
    if (!shouldHandleMessage(msg, this.cfg, matched !== null)) return;
    // Nothing remotely expensive or externally visible happens before duplicate gateway deliveries are discarded.
    if (this.deduper.isDuplicate(messageDedupeKey(msg))) return;

    const typed = cleaned;
    let text = cleaned;
    const { images, saved, lines } = await ingestAttachments(this.extractAttachments(msg), {
      inbox: this.inbox,
      imageLimit: QQ_IMAGE_LIMIT,
      logScope: "qq",
      ...(this.transcribe ? { transcribe: this.transcribe } : {}),
    });
    for (const line of lines) text = text ? `${text}\n${line}` : line;
    if (!typed && !images.length && !saved && !lines.length) {
      log.debug("ignored a message with nothing to act on", "qq");
      return;
    }

    const place: Place = {
      platform: "qq",
      key: placeKey(scene.scope, scene.targetId),
      title: placeTitle(scene.scope, scene.targetId),
    };
    // Clone only this delivery's target. Proactive post()/cross-place outgoing() never inherit this msgId.
    const target: ReplyTarget = { ...msg.replyTarget, msgId: msg.messageId };
    const out = this.targetOutgoing(target, msg.timestamp);
    const cmdName = matched?.command.name;
    if (cmdName === "model" && !matched!.args.trim() && !images.length && this.gateway.models) {
      const providers = (await this.gateway.models()) ?? [];
      await out.reply(formatModelList(providers, this.gateway.status(placeId(place)).model));
      return;
    }

    let quoted: string | undefined;
    if (msg.refMsgIdx) {
      const trigger = this.cron?.byMessageId(msg.refMsgIdx);
      if (trigger?.output.trim()) quoted = trigger.output;
    }
    try {
      await this.gateway.message(place, out, text, images.length ? images : undefined, quoted);
    } finally {
      if (cmdName && !isRunCommand(matched)) {
        await out.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "qq"));
      }
    }
  }
}

function hasOfficialImageMagic(bytes: Buffer): boolean {
  const png = bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const jpeg = bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const gif = bytes.length >= 6 && (bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a");
  return png || jpeg || gif;
}

function mediaTypeFor(path: string): MediaFileType {
  const ext = extname(path).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) return MediaFileType.IMAGE;
  if ([".mp4", ".mov", ".webm", ".mkv"].includes(ext)) return MediaFileType.VIDEO;
  if (ext === ".silk" || ext === ".amr") return MediaFileType.VOICE;
  return MediaFileType.FILE;
}
