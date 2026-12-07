export interface TgUser {
  id: number;
  is_bot: boolean;
  first_name?: string;
  username?: string;
}

export interface TgChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  is_forum?: boolean;
}

export interface TgMessageEntity {
  type: string;
  offset: number;
  length: number;
  user?: TgUser;
}

export interface TgPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TgDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgAudio {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgVideo {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgVoice {
  file_id: string;
  mime_type?: string;
  file_size?: number;
}

export interface TgMessage {
  message_id: number;
  from?: TgUser;
  chat: TgChat;
  date?: number;
  message_thread_id?: number;
  is_topic_message?: boolean;
  text?: string;
  caption?: string;
  entities?: TgMessageEntity[];
  caption_entities?: TgMessageEntity[];
  photo?: TgPhotoSize[];
  document?: TgDocument;
  audio?: TgAudio;
  video?: TgVideo;
  voice?: TgVoice;
  reply_to_message?: TgMessage;
  forum_topic_created?: { name: string };
  forum_topic_edited?: { name?: string };
}

export interface TgCallbackQuery {
  id: string;
  from: TgUser;
  message?: TgMessage;
  data?: string;
}

export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  channel_post?: TgMessage;
  callback_query?: TgCallbackQuery;
}

export interface TgInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TgInlineKeyboardMarkup {
  inline_keyboard: TgInlineKeyboardButton[][];
}

export interface TgBotCommand {
  command: string;
  description: string;
}

export interface TgFile {
  file_id: string;
  file_size?: number;
  file_path?: string;
}

export class TelegramApiError extends Error {
  constructor(
    readonly method: string,
    readonly description: string,
    readonly errorCode?: number,
    readonly retryAfter?: number,
  ) {
    super(`Telegram ${method} failed${errorCode ? ` (${errorCode})` : ""}: ${description}`);
  }
}

export interface TelegramClientOptions {
  token: string;
  apiRoot?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export class TelegramClient {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly fileBaseUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(o: TelegramClientOptions) {
    this.token = o.token;
    const root = (o.apiRoot ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.baseUrl = `${root}/bot${o.token}`;
    this.fileBaseUrl = `${root}/file/bot${o.token}`;
    this.fetchFn = o.fetch ?? fetch;
    this.sleepFn = o.sleep ?? defaultSleep;
  }

  private redact(text: string): string {
    if (!this.token) return text;
    let out = text
      .replaceAll(`/file/bot${this.token}`, "/file/bot[REDACTED]")
      .replaceAll(`/bot${this.token}`, "/bot[REDACTED]");
    if (this.token.length >= 10) out = out.replaceAll(this.token, "[REDACTED]");
    return out;
  }

  private sanitizeError(err: unknown): Error {
    if (err instanceof TelegramApiError) {
      const desc = this.redact(err.description);
      if (desc === err.description) return err;
      return new TelegramApiError(err.method, desc, err.errorCode, err.retryAfter);
    }
    if (err instanceof Error) {
      const msg = this.redact(err.message);
      if (msg === err.message) return err;
      const copy = new Error(msg, err.cause !== undefined ? { cause: err.cause } : undefined);
      copy.name = err.name;
      return copy;
    }
    return new Error(this.redact(String(err)));
  }

  private async call<T>(
    method: string,
    body?: Record<string, unknown> | FormData,
    signal?: AbortSignal,
  ): Promise<T> {
    const maxAttempts = 3;
    try {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const isForm = body instanceof FormData;
        const res = await this.fetchFn(`${this.baseUrl}/${method}`, {
          method: "POST",
          ...(isForm
            ? { body }
            : body !== undefined
              ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
              : {}),
          ...(signal ? { signal } : {}),
        });

        let payload: { ok: boolean; result?: T; description?: string; error_code?: number; parameters?: { retry_after?: number } };
        try {
          payload = (await res.json()) as typeof payload;
        } catch {
          throw new TelegramApiError(method, `HTTP ${res.status}`, res.status);
        }

        if (payload.ok) return payload.result as T;

        const retryAfter = payload.parameters?.retry_after;
        if (payload.error_code === 429 && retryAfter !== undefined && attempt < maxAttempts) {
          await this.sleepFn(retryAfter * 1000, signal);
          continue;
        }
        throw new TelegramApiError(method, payload.description ?? `HTTP ${res.status}`, payload.error_code ?? res.status, retryAfter);
      }
      throw new TelegramApiError(method, "rate limit retries exhausted", 429);
    } catch (e) {
      throw this.sanitizeError(e);
    }
  }

  getMe(signal?: AbortSignal): Promise<TgUser> {
    return this.call("getMe", undefined, signal);
  }

  deleteWebhook(dropPendingUpdates = false, signal?: AbortSignal): Promise<boolean> {
    return this.call("deleteWebhook", { drop_pending_updates: dropPendingUpdates }, signal);
  }

  setMyCommands(
    commands: TgBotCommand[],
    scope?: { type: "default" | "all_private_chats" | "all_group_chats" },
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.call("setMyCommands", { commands, ...(scope ? { scope } : {}) }, signal);
  }

  getUpdates(
    params: { offset?: number; timeout?: number; allowed_updates?: string[] },
    signal?: AbortSignal,
  ): Promise<TgUpdate[]> {
    return this.call("getUpdates", params, signal);
  }

  sendMessage(params: {
    chat_id: string | number;
    text: string;
    parse_mode?: "HTML";
    message_thread_id?: number;
    reply_markup?: TgInlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<TgMessage> {
    return this.call("sendMessage", params);
  }

  editMessageText(params: {
    chat_id: string | number;
    message_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_markup?: TgInlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<TgMessage | boolean> {
    return this.call("editMessageText", params);
  }

  deleteMessage(chatId: string | number, messageId: number): Promise<boolean> {
    return this.call("deleteMessage", { chat_id: chatId, message_id: messageId });
  }

  sendChatAction(chatId: string | number, action: "typing", messageThreadId?: number): Promise<boolean> {
    return this.call("sendChatAction", {
      chat_id: chatId,
      action,
      ...(messageThreadId !== undefined ? { message_thread_id: messageThreadId } : {}),
    });
  }

  setMessageReaction(chatId: string | number, messageId: number, emoji: string): Promise<boolean> {
    return this.call("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: [{ type: "emoji", emoji }],
    });
  }

  private sendMedia(
    method: "sendPhoto" | "sendDocument" | "sendVoice",
    field: "photo" | "document" | "voice",
    defaultMime: string,
    params: {
      chat_id: string | number;
      bytes: Buffer | Uint8Array;
      filename: string;
      mimeType?: string;
      caption?: string;
      parse_mode?: "HTML";
      message_thread_id?: number;
    },
  ): Promise<TgMessage> {
    const form = new FormData();
    form.set("chat_id", String(params.chat_id));
    form.set(field, new Blob([new Uint8Array(params.bytes)], { type: params.mimeType ?? defaultMime }), params.filename);
    if (params.caption !== undefined) form.set("caption", params.caption);
    if (params.parse_mode) form.set("parse_mode", params.parse_mode);
    if (params.message_thread_id !== undefined) form.set("message_thread_id", String(params.message_thread_id));
    return this.call(method, form);
  }

  sendPhoto(params: {
    chat_id: string | number;
    bytes: Buffer | Uint8Array;
    filename: string;
    mimeType?: string;
    caption?: string;
    parse_mode?: "HTML";
    message_thread_id?: number;
  }): Promise<TgMessage> {
    return this.sendMedia("sendPhoto", "photo", "application/octet-stream", params);
  }

  sendDocument(params: {
    chat_id: string | number;
    bytes: Buffer | Uint8Array;
    filename: string;
    mimeType?: string;
    caption?: string;
    parse_mode?: "HTML";
    message_thread_id?: number;
  }): Promise<TgMessage> {
    return this.sendMedia("sendDocument", "document", "application/octet-stream", params);
  }

  sendVoice(params: {
    chat_id: string | number;
    bytes: Buffer | Uint8Array;
    filename: string;
    mimeType?: string;
    caption?: string;
    parse_mode?: "HTML";
    message_thread_id?: number;
  }): Promise<TgMessage> {
    return this.sendMedia("sendVoice", "voice", "audio/ogg", params);
  }

  getFile(fileId: string): Promise<TgFile> {
    return this.call("getFile", { file_id: fileId });
  }

  async downloadFile(filePath: string): Promise<Buffer> {
    if (!filePath || filePath.startsWith("/") || filePath.includes("..")) {
      throw new Error(`Refusing invalid Telegram file_path: ${filePath}`);
    }
    try {
      const res = await this.fetchFn(`${this.fileBaseUrl}/${filePath}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      throw this.sanitizeError(e);
    }
  }

  answerCallbackQuery(callbackQueryId: string, text?: string): Promise<boolean> {
    return this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text !== undefined ? { text } : {}),
    });
  }
}
