import { readFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RhoConfig } from "../../config/load.ts";
import type { TelegramConfig } from "../../config/platforms.ts";
import type { CommandRegistry } from "../../gateway/commands.ts";
import { placeId, type Gateway, type Outgoing, type Place, type Platform } from "../../gateway/platform.ts";
import { log } from "../../log.ts";
import { approvalText, FULL_DETAIL_MAX_MESSAGES, fullDetailMessages } from "../shared/approval-text.ts";
import { ingestAttachments, type IncomingAttachment, type TranscribeAudio } from "../shared/attachments.ts";
import { escapeHtml } from "../shared/markdown.ts";
import { keepProvider, modelAt, pageCount, PICKER_TTL_MS } from "../shared/model-list.ts";
import { headerFor, ProgressHub, ProgressMessage } from "../shared/progress.ts";
import { sendFileTool } from "../shared/send-file.ts";
import { planReply } from "../shared/split.ts";
import {
  TelegramApiError,
  TelegramClient,
  type TgCallbackQuery,
  type TgInlineKeyboardMarkup,
  type TgMessage,
  type TgUpdate,
} from "./api.ts";
import { approvalKeyboard, parseApprovalCallback } from "./approval.ts";
import { isParseEntitiesError, markdownToTelegramHtml } from "./format.ts";
import {
  cleanMessageText,
  filterCommandsForMenu,
  parsePlaceId,
  placeKey,
  placeTitle,
  shouldHandleMessage,
  type TelegramTarget,
} from "./listen.ts";
import { parsePickerCallback, pickerView, TG_PICKER_PAGE, type TelegramPickerState } from "./picker.ts";
import { readTelegramState, writeTelegramState } from "./state.ts";

const TG_TEXT_LIMIT = 4096;
const TG_CAPTION_LIMIT = 1024;
const TG_DOWNLOAD_LIMIT = 20 * 1024 * 1024;
const TG_IMAGE_LIMIT = 20 * 1024 * 1024;
const TYPING_REFRESH_MS = 4000;
const STOP_DRAIN_TIMEOUT_MS = 3000;
const PHOTO_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const RUN_COMMANDS = new Set(["steer", "queue"]);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isNotModified = (e: unknown) => e instanceof TelegramApiError && /message is not modified/i.test(e.description);

export interface TelegramPlatformOptions {
  apiRoot?: string;
  fetch?: typeof fetch;
  dataDir?: string;
  pollTimeoutSec?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  typingRefreshMs?: number;
  stopDrainTimeoutMs?: number;
  transcribe?: TranscribeAudio;
}

export class TelegramPlatform implements Platform {
  readonly name = "telegram";
  private readonly client: TelegramClient;
  private gateway: Gateway | null = null;
  private botId = 0;
  private botUsername = "";
  private stopped = false;
  private pollAbort: AbortController | null = null;
  private pollLoop: Promise<void> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly topicNames = new Map<string, string>();
  private readonly typingTimers = new Set<ReturnType<typeof setInterval>>();
  private readonly pickers = new Map<string, TelegramPickerState & { place: Place; target: TelegramTarget; timer: ReturnType<typeof setTimeout> }>();
  private readonly pollTimeoutSec: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly typingRefreshMs: number;
  private readonly stopDrainTimeoutMs: number;
  private readonly dataDir: string | undefined;
  private readonly transcribe: TranscribeAudio | undefined;

  constructor(
    private readonly cfg: Omit<TelegramConfig, "enabled" | "token"> & { token: string },
    private readonly runs: RhoConfig["runs"],
    private readonly commands: CommandRegistry,
    private readonly inbox: string,
    private readonly cron?: { byMessageId(id: string): { output: string } | undefined },
    options: TelegramPlatformOptions = {},
  ) {
    this.client = new TelegramClient({
      token: cfg.token,
      ...(options.apiRoot ? { apiRoot: options.apiRoot } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.dataDir = options.dataDir;
    this.pollTimeoutSec = options.pollTimeoutSec ?? 50;
    this.backoffBaseMs = options.backoffBaseMs ?? 1000;
    this.backoffMaxMs = options.backoffMaxMs ?? 30_000;
    this.typingRefreshMs = options.typingRefreshMs ?? TYPING_REFRESH_MS;
    this.stopDrainTimeoutMs = options.stopDrainTimeoutMs ?? STOP_DRAIN_TIMEOUT_MS;
    this.transcribe = options.transcribe;
  }

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
    this.stopped = false;
    this.pollAbort = new AbortController();

    const me = await this.client.getMe(this.pollAbort.signal);
    this.botId = me.id;
    this.botUsername = me.username ?? "";

    await this.client.deleteWebhook(false, this.pollAbort.signal);
    await this.registerCommands(this.pollAbort.signal);

    this.pollLoop = this.runPolling();
    log.info(`connected as @${this.botUsername || this.botId}`, "telegram");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollAbort?.abort();
    for (const timer of this.typingTimers) clearInterval(timer);
    this.typingTimers.clear();
    for (const p of this.pickers.values()) clearTimeout(p.timer);
    this.pickers.clear();
    if (this.pollLoop) {
      await this.pollLoop.catch(() => {});
      this.pollLoop = null;
    }
    await this.drainInFlight();
    this.pollAbort = null;
  }

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(dirname(this.inbox), out)];
  }

  async homePlace(): Promise<string | undefined> {
    const home = this.cfg.homeChannel;
    if (!home) return undefined;
    if (home === "dm") return `telegram:dm-${this.cfg.ownerId}`;
    return home === this.cfg.ownerId ? `telegram:dm-${home}` : `telegram:group-${home}`;
  }

  async post(place: string, text: string): Promise<string[]> {
    const target = parsePlaceId(place);
    if (!target) {
      log.warn(`cannot post to ${place}: invalid telegram place`, "telegram");
      return [];
    }
    try {
      return await this.sendReplyPlan(target, text);
    } catch (e) {
      if (e instanceof TelegramApiError && e.errorCode === 403) {
        log.warn(
          `cannot post to ${place} (${e.description}); send /start to the bot in Telegram first`,
          "telegram",
        );
        return [];
      }
      throw e;
    }
  }

  outgoing(place: string): Outgoing | undefined {
    const target = parsePlaceId(place);
    if (!target) return undefined;
    return this.targetOutgoing(target);
  }

  private async registerCommands(signal?: AbortSignal): Promise<void> {
    const { valid, skipped } = filterCommandsForMenu(this.commands.list());
    if (skipped.length) {
      log.debug(`skipped commands for Telegram menu: ${skipped.join(", ")}`, "telegram");
    }
    if (!valid.length) return;
    await this.client.setMyCommands(valid, { type: "default" }, signal).catch((e) => {
      log.warn(`setMyCommands (default) failed: ${errMsg(e)}`, "telegram");
    });
    await this.client.setMyCommands(valid, { type: "all_group_chats" }, signal).catch((e) => {
      log.warn(`setMyCommands (all_group_chats) failed: ${errMsg(e)}`, "telegram");
    });
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  private async drainInFlight(): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.stopDrainTimeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled([...this.inFlight]), timeout]);
    if (timer) clearTimeout(timer);
  }

  private saveOffset(offset: number): void {
    if (!this.dataDir) return;
    try {
      writeTelegramState(this.dataDir, { botId: this.botId, offset });
    } catch (e) {
      log.warn(`could not persist Telegram state: ${errMsg(e)}`, "telegram");
    }
  }

  private async runPolling(): Promise<void> {
    const saved = this.dataDir ? readTelegramState(this.dataDir) : {};
    let offset = saved.botId !== undefined && saved.botId !== this.botId ? 0 : (saved.offset ?? 0);
    let attempt = 0;
    let outageLogged = false;

    while (!this.stopped) {
      try {
        const updates = await this.client.getUpdates(
          {
            ...(offset > 0 ? { offset } : {}),
            timeout: this.pollTimeoutSec,
            allowed_updates: ["message", "callback_query"],
          },
          this.pollAbort?.signal,
        );
        if (outageLogged) {
          log.info("Telegram polling recovered", "telegram");
          outageLogged = false;
        }
        attempt = 0;
        if (this.stopped) break;
        let nextOffset = offset;
        for (const u of updates) {
          nextOffset = Math.max(nextOffset, u.update_id + 1);
          this.track(
            this.handleUpdate(u).catch((e) => log.error(`update handler failed: ${errMsg(e)}`, "telegram")),
          );
        }
        if (nextOffset !== offset) {
          offset = nextOffset;
          this.saveOffset(offset);
        }
      } catch (e) {
        if (this.stopped || this.pollAbort?.signal.aborted) break;
        if (!outageLogged) {
          log.warn(`Telegram polling error (will retry): ${errMsg(e)}`, "telegram");
          outageLogged = true;
        }
        const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(attempt, 6));
        attempt++;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          const onAbort = () => { clearTimeout(timer); resolve(); };
          this.pollAbort?.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  }

  /** Exposed for unit tests to feed updates directly when desired. */
  async handleUpdate(u: TgUpdate): Promise<void> {
    if (u.callback_query) {
      await this.onCallbackQuery(u.callback_query).catch((e) =>
        log.error(`callback_query handler failed: ${errMsg(e)}`, "telegram"),
      );
      return;
    }
    if (u.message) {
      await this.onMessage(u.message).catch((e) =>
        log.error(`message handler failed: ${errMsg(e)}`, "telegram"),
      );
    }
  }

  private async sendFormatted(
    target: TelegramTarget,
    markdown: string,
    extra: { reply_markup?: TgInlineKeyboardMarkup; preRenderedHtml?: string } = {},
  ): Promise<TgMessage> {
    let html: string | undefined;
    try {
      html = extra.preRenderedHtml ?? markdownToTelegramHtml(markdown);
    } catch {
      html = undefined;
    }
    if (html !== undefined && html.length <= TG_TEXT_LIMIT) {
      try {
        return await this.client.sendMessage({
          chat_id: target.chatId,
          text: html,
          parse_mode: "HTML",
          ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
          ...(extra.reply_markup ? { reply_markup: extra.reply_markup } : {}),
        });
      } catch (e) {
        if (!isParseEntitiesError(e)) throw e;
        log.debug(`Telegram HTML rejected, falling back to plain text: ${errMsg(e)}`, "telegram");
      }
    }
    const plain = markdown.length <= TG_TEXT_LIMIT ? markdown : `${markdown.slice(0, TG_TEXT_LIMIT - 1)}…`;
    return this.client.sendMessage({
      chat_id: target.chatId,
      text: plain,
      ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
      ...(extra.reply_markup ? { reply_markup: extra.reply_markup } : {}),
    });
  }

  private async editFormatted(
    target: TelegramTarget,
    messageId: number,
    markdown: string,
    extra: { reply_markup?: TgInlineKeyboardMarkup; preRenderedHtml?: string } = {},
  ): Promise<void> {
    let html: string | undefined;
    try {
      html = extra.preRenderedHtml ?? markdownToTelegramHtml(markdown);
    } catch {
      html = undefined;
    }
    if (html !== undefined && html.length <= TG_TEXT_LIMIT) {
      try {
        await this.client.editMessageText({
          chat_id: target.chatId,
          message_id: messageId,
          text: html,
          parse_mode: "HTML",
          ...(extra.reply_markup ? { reply_markup: extra.reply_markup } : {}),
        });
        return;
      } catch (e) {
        if (isNotModified(e)) return;
        if (!isParseEntitiesError(e)) throw e;
        log.debug(`Telegram HTML edit rejected, falling back to plain text: ${errMsg(e)}`, "telegram");
      }
    }
    const plain = markdown.length <= TG_TEXT_LIMIT ? markdown : `${markdown.slice(0, TG_TEXT_LIMIT - 1)}…`;
    try {
      await this.client.editMessageText({
        chat_id: target.chatId,
        message_id: messageId,
        text: plain,
        ...(extra.reply_markup ? { reply_markup: extra.reply_markup } : {}),
      });
    } catch (e) {
      if (!isNotModified(e)) throw e;
    }
  }

  private async sendReplyPlan(target: TelegramTarget, text: string): Promise<string[]> {
    // Measure after conversion: if a converted chunk exceeds TG_TEXT_LIMIT, re-plan with a smaller markdown budget.
    let plan = planReply(text, { limit: TG_TEXT_LIMIT, maxMessages: 4 });
    if (!plan.file) {
      const fitsHtml = plan.messages.every((m) => {
        try { return markdownToTelegramHtml(m).length <= TG_TEXT_LIMIT; } catch { return m.length <= TG_TEXT_LIMIT; }
      });
      if (!fitsHtml) {
        plan = planReply(text, { limit: 3000, maxMessages: 4 });
      }
    }

    const ids: string[] = [];
    for (const chunk of plan.messages) {
      const sent = await this.sendFormatted(target, chunk);
      ids.push(`${target.chatId}/${sent.message_id}`);
    }
    if (plan.file) {
      const sent = await this.client.sendDocument({
        chat_id: target.chatId,
        bytes: Buffer.from(plan.file.content, "utf8"),
        filename: plan.file.name,
        mimeType: "text/markdown",
        ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
      });
      ids.push(`${target.chatId}/${sent.message_id}`);
    }
    return ids;
  }

  private readonly progressHubsByTarget = new Map<string, ProgressHub>();

  private targetOutgoing(target: TelegramTarget, sourceMessageId?: number): Outgoing {
    let typingTimer: ReturnType<typeof setInterval> | undefined;
    const stopTyping = () => {
      if (typingTimer) {
        clearInterval(typingTimer);
        this.typingTimers.delete(typingTimer);
        typingTimer = undefined;
      }
    };
    const sendTypingOnce = () =>
      this.client.sendChatAction(target.chatId, "typing", target.threadId).catch((e) => {
        log.debug(`sendChatAction failed: ${errMsg(e)}`, "telegram");
      });

    const key = `${target.chatId}/${target.threadId ?? ""}`;
    let hub = this.progressHubsByTarget.get(key);
    if (!hub) {
      hub = new ProgressHub();
      this.progressHubsByTarget.set(key, hub);
    }
    let progress: ProgressMessage | undefined;
    const startProgress = () => {
      const current = progress ?? new ProgressMessage(
        async (text) => {
          const sent = await this.client.sendMessage({
            chat_id: target.chatId,
            text,
            ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
          });
          return {
            edit: async (next) => {
              try {
                await this.client.editMessageText({
                  chat_id: target.chatId,
                  message_id: sent.message_id,
                  text: next,
                });
              } catch (e) {
                if (!isNotModified(e)) throw e;
              }
            },
            delete: async () => {
              await this.client.deleteMessage(target.chatId, sent.message_id).catch(() => {});
            },
          };
        },
        { maxChars: 3000, lineChars: 120 },
      );
      progress = current;
      hub.start(current);
      return current;
    };

    return {
      reply: async (text) => {
        stopTyping();
        await this.sendReplyPlan(target, text);
      },
      typing: async () => {
        await sendTypingOnce();
        if (!typingTimer && !this.stopped) {
          typingTimer = setInterval(() => {
            void sendTypingOnce();
          }, this.typingRefreshMs);
          typingTimer.unref?.();
          this.typingTimers.add(typingTimer);
        }
      },
      progress: (line) => startProgress().update(line),
      detail: (line) => startProgress().detail(line),
      status: (view) => { hub.header(headerFor(view)); },
      finishProgress: async (ok) => {
        stopTyping();
        const current = progress;
        if (!current) return;
        try { await current.finish(ok, this.runs.cleanupProgress); }
        finally { hub.finish(current); }
      },
      ack: async (kind) => {
        if (sourceMessageId === undefined) return;
        const emoji = kind === "steered" ? "🤔" : "👀";
        await this.client.setMessageReaction(target.chatId, sourceMessageId, emoji).catch((e) => {
          log.debug(`setMessageReaction failed: ${errMsg(e)}`, "telegram");
        });
      },
      attach: async (filePath, caption) => {
        const bytes = await readFile(filePath);
        const filename = basename(filePath);
        const ext = extname(filename).toLowerCase();
        const isPhoto = PHOTO_EXTS.has(ext);
        const isVoice = ext === ".ogg";
        const sendMedia = async (cap?: string, parseMode?: "HTML") => {
          const base = {
            chat_id: target.chatId,
            bytes,
            filename,
            ...(cap !== undefined ? { caption: cap } : {}),
            ...(parseMode ? { parse_mode: parseMode } : {}),
            ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
          };
          return isPhoto ? this.client.sendPhoto(base) : isVoice ? this.client.sendVoice(base) : this.client.sendDocument(base);
        };
        if (!caption) {
          await sendMedia();
          return;
        }
        const clipped = caption.length <= TG_CAPTION_LIMIT ? caption : `${caption.slice(0, TG_CAPTION_LIMIT - 1)}…`;
        let html: string | undefined;
        try {
          html = markdownToTelegramHtml(clipped);
        } catch {
          html = undefined;
        }
        if (html !== undefined && html.length <= TG_CAPTION_LIMIT) {
          try {
            await sendMedia(html, "HTML");
            return;
          } catch (e) {
            if (!isParseEntitiesError(e)) throw e;
          }
        }
        await sendMedia(clipped);
      },
      approval: async (v) => {
        if (v.fullDetail !== undefined) {
          const chunks = fullDetailMessages(v.fullDetail, 3800);
          if (chunks.length <= FULL_DETAIL_MAX_MESSAGES) {
            for (const c of chunks) {
              const inner = c.startsWith("```\n") && c.endsWith("\n```") ? c.slice(4, -4) : c;
              await this.sendFormatted(target, c, { preRenderedHtml: `<pre>${escapeHtml(inner)}</pre>` });
            }
          } else {
            await this.client.sendDocument({
              chat_id: target.chatId,
              bytes: Buffer.from(v.fullDetail, "utf8"),
              filename: "install-list.txt",
              mimeType: "text/plain",
              caption: "Full list attached.",
              ...(target.threadId !== undefined ? { message_thread_id: target.threadId } : {}),
            });
          }
        }
        const promptMd = approvalText(v, undefined, { limit: 3500 });
        const sent = await this.sendFormatted(target, promptMd, { reply_markup: approvalKeyboard(v) });
        return {
          settle: async (outcome) => {
            const settledMd = approvalText(v, outcome, { limit: 3500 });
            await this.editFormatted(target, sent.message_id, settledMd, { reply_markup: { inline_keyboard: [] } });
          },
        };
      },
      // No `secret` method: Telegram has no masked secret input (Q13).
    };
  }

  private extractAttachments(m: TgMessage): IncomingAttachment[] {
    const items: IncomingAttachment[] = [];
    const fetchFile = (fileId: string) => async () => {
      const f = await this.client.getFile(fileId);
      if (!f.file_path) throw new Error("missing file_path");
      return this.client.downloadFile(f.file_path);
    };
    const skipFor = (size?: number) =>
      size !== undefined && size > TG_DOWNLOAD_LIMIT ? "over Telegram's bot download limit" : undefined;

    if (m.photo?.length) {
      const largest = m.photo.reduce((best, cur) => (cur.width * cur.height >= best.width * best.height ? cur : best));
      const skip = skipFor(largest.file_size);
      items.push({
        name: `photo-${m.message_id}.jpg`,
        mimeType: "image/jpeg",
        ...(largest.file_size !== undefined ? { size: largest.file_size } : {}),
        ...(skip ? { skipReason: skip } : {}),
        fetch: fetchFile(largest.file_id),
      });
    }
    if (m.document) {
      const skip = skipFor(m.document.file_size);
      items.push({
        name: m.document.file_name || `document-${m.message_id}`,
        ...(m.document.mime_type ? { mimeType: m.document.mime_type } : {}),
        ...(m.document.file_size !== undefined ? { size: m.document.file_size } : {}),
        ...(skip ? { skipReason: skip } : {}),
        fetch: fetchFile(m.document.file_id),
      });
    }
    if (m.audio) {
      const skip = skipFor(m.audio.file_size);
      items.push({
        name: m.audio.file_name || `audio-${m.message_id}.mp3`,
        mimeType: m.audio.mime_type ?? "audio/mpeg",
        ...(m.audio.file_size !== undefined ? { size: m.audio.file_size } : {}),
        ...(skip ? { skipReason: skip } : {}),
        fetch: fetchFile(m.audio.file_id),
      });
    }
    if (m.video) {
      const skip = skipFor(m.video.file_size);
      items.push({
        name: m.video.file_name || `video-${m.message_id}.mp4`,
        mimeType: m.video.mime_type ?? "video/mp4",
        ...(m.video.file_size !== undefined ? { size: m.video.file_size } : {}),
        ...(skip ? { skipReason: skip } : {}),
        fetch: fetchFile(m.video.file_id),
      });
    }
    if (m.voice) {
      const skip = skipFor(m.voice.file_size);
      items.push({
        name: `voice-${m.message_id}.ogg`,
        mimeType: m.voice.mime_type ?? "audio/ogg",
        voice: true,
        ...(m.voice.file_size !== undefined ? { size: m.voice.file_size } : {}),
        ...(skip ? { skipReason: skip } : {}),
        fetch: fetchFile(m.voice.file_id),
      });
    }
    return items;
  }

  private async onMessage(m: TgMessage): Promise<void> {
    if (!this.gateway) return;
    // Track forum topic names from service messages.
    if (m.message_thread_id !== undefined) {
      const topicKey = `${m.chat.id}/${m.message_thread_id}`;
      if (m.forum_topic_created?.name) {
        this.topicNames.set(topicKey, m.forum_topic_created.name);
        return;
      }
      if (m.forum_topic_edited?.name) {
        this.topicNames.set(topicKey, m.forum_topic_edited.name);
        return;
      }
    }

    if (!shouldHandleMessage(m, this.cfg.ownerId, this.cfg.chats, this.botId, this.botUsername)) return;

    const rawText = m.text ?? m.caption ?? "";
    let text = cleanMessageText(rawText, this.botUsername);
    const typed = text;

    const { images, saved, lines } = await ingestAttachments(this.extractAttachments(m), {
      inbox: this.inbox,
      imageLimit: TG_IMAGE_LIMIT,
      logScope: "telegram",
      ...(this.transcribe ? { transcribe: this.transcribe } : {}),
    });
    for (const line of lines) text = text ? `${text}\n${line}` : line;

    if (!typed && !images.length && !saved && !lines.length) {
      log.debug("ignored a message with nothing to act on", "telegram");
      return;
    }

    const threadId = m.is_topic_message ? m.message_thread_id : undefined;
    const key = placeKey(m.chat, threadId, m.is_topic_message);
    const topicName = threadId !== undefined ? this.topicNames.get(`${m.chat.id}/${threadId}`) : undefined;
    const place: Place = { platform: "telegram", key, title: placeTitle(m.chat, threadId, topicName) };
    const target: TelegramTarget = { chatId: String(m.chat.id), ...(threadId !== undefined ? { threadId } : {}) };

    // Cron reply attribution.
    let quoted: string | undefined;
    if (m.reply_to_message) {
      const trigger = this.cron?.byMessageId(`${m.chat.id}/${m.reply_to_message.message_id}`);
      if (trigger?.output.trim()) quoted = trigger.output;
    }

    const matched = this.commands.match(text);
    const cmdName = matched?.command.name;
    if (cmdName === "model" && !matched!.args.trim() && !images.length && this.gateway.models) {
      await this.openPicker(place, target);
      return;
    }

    const out = this.targetOutgoing(target, m.message_id);
    try {
      await this.gateway.message(place, out, text, images.length ? images : undefined, quoted);
    } finally {
      if (cmdName && !RUN_COMMANDS.has(cmdName)) {
        await out.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "telegram"));
      }
    }
  }

  private async openPicker(place: Place, target: TelegramTarget): Promise<void> {
    const providers = (await this.gateway!.models?.()) ?? [];
    const current = this.gateway!.status(placeId(place)).model;
    const id = Math.random().toString(36).slice(2, 10);
    const first = providers.findIndex((p) => current.startsWith(`${p.id}/`));
    const timer = setTimeout(() => this.pickers.delete(id), PICKER_TTL_MS);
    timer.unref?.();
    const state: TelegramPickerState & { place: Place; target: TelegramTarget; timer: ReturnType<typeof setTimeout> } = {
      current,
      providers,
      provider: Math.max(0, first),
      page: 0,
      screen: "providers",
      place,
      target,
      timer,
    };
    this.pickers.set(id, state);
    const view = pickerView(id, state);
    await this.sendFormatted(target, `Model: ${current}`, {
      preRenderedHtml: view.html,
      reply_markup: view.reply_markup,
    });
  }

  private async onCallbackQuery(cq: TgCallbackQuery): Promise<void> {
    if (!this.gateway || !cq.data) return;

    const ap = parseApprovalCallback(cq.data);
    if (ap) {
      if (String(cq.from.id) !== this.cfg.ownerId) {
        await this.client.answerCallbackQuery(cq.id, "Not for you.");
        return;
      }
      const ok = await this.gateway.answerApproval(ap.id, ap.choice);
      await this.client.answerCallbackQuery(cq.id, ok ? undefined : "This approval is no longer pending.");
      return;
    }

    const mp = parsePickerCallback(cq.data);
    if (!mp) return;
    if (String(cq.from.id) !== this.cfg.ownerId) {
      await this.client.answerCallbackQuery(cq.id, "Not for you.");
      return;
    }
    const s = this.pickers.get(mp.id);
    if (!s || !cq.message) {
      await this.client.answerCallbackQuery(cq.id, "This picker has expired. Run /model again.");
      return;
    }

    const msgId = cq.message.message_id;
    const render = async () => {
      const view = pickerView(mp.id, s);
      await this.editFormatted(s.target, msgId, `Model: ${s.current}`, {
        preRenderedHtml: view.html,
        reply_markup: view.reply_markup,
      });
    };

    if (mp.action === "prov") {
      const idx = Number(mp.arg);
      if (Number.isInteger(idx) && idx >= 0 && idx < s.providers.length) {
        s.provider = idx;
        s.page = 0;
        s.screen = "models";
      }
      await render();
      await this.client.answerCallbackQuery(cq.id);
    } else if (mp.action === "back") {
      s.screen = "providers";
      await render();
      await this.client.answerCallbackQuery(cq.id);
    } else if (mp.action === "prev" || mp.action === "next") {
      const pages = pageCount(s.providers[s.provider], TG_PICKER_PAGE);
      s.page = Math.min(pages - 1, Math.max(0, s.page + (mp.action === "next" ? 1 : -1)));
      await render();
      await this.client.answerCallbackQuery(cq.id);
    } else if (mp.action === "refresh") {
      const was = s.providers[s.provider]?.id;
      s.providers = (await this.gateway.models?.({ force: true })) ?? [];
      s.provider = keepProvider(s.providers, was);
      s.page = 0;
      await render();
      await this.client.answerCallbackQuery(cq.id, "Refreshed.");
    } else if (mp.action === "model" || mp.action === "reset") {
      const arg = mp.action === "reset" ? "reset" : modelAt(s, mp.arg)?.ref;
      if (!arg) {
        await this.client.answerCallbackQuery(cq.id, "Model not found.");
        return;
      }
      clearTimeout(s.timer);
      this.pickers.delete(mp.id);
      await this.client.answerCallbackQuery(cq.id);
      const base = this.targetOutgoing(s.target);
      const out: Outgoing = {
        ...base,
        reply: async (t) => {
          await this.editFormatted(s.target, msgId, t, { reply_markup: { inline_keyboard: [] } }).catch(() => base.reply(t));
        },
      };
      try {
        await this.gateway.message(s.place, out, `/model ${arg}`);
      } finally {
        await base.finishProgress(true).catch(() => {});
      }
    }
  }
}
