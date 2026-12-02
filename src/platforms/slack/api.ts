export interface SlackFile {
  id?: string;
  name?: string;
  mimetype?: string;
  size?: number;
  url_private_download?: string;
  url_private?: string;
}

export interface SlackMessageEvent {
  type: "message" | "app_mention";
  subtype?: string;
  user?: string;
  bot_id?: string;
  channel: string;
  channel_type?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  files?: SlackFile[];
}

export interface SlackSocketEnvelope {
  envelope_id?: string;
  type: "hello" | "disconnect" | "events_api" | "interactive" | "slash_commands";
  reason?: string;
  payload?: Record<string, unknown>;
}

export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    readonly retryAfter?: number,
  ) {
    super(`Slack ${method} failed: ${code}`);
  }
}

export interface SlackClientOptions {
  botToken: string;
  appToken: string;
  apiBase?: string;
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

export class SlackClient {
  private readonly apiBase: string;
  private readonly customApiOrigin: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(private readonly o: SlackClientOptions) {
    this.apiBase = (o.apiBase ?? "https://slack.com/api").replace(/\/+$/, "");
    this.customApiOrigin = o.apiBase ? new URL(this.apiBase).origin : undefined;
    this.fetchFn = o.fetch ?? fetch;
    this.sleepFn = o.sleep ?? defaultSleep;
  }

  private async call<T extends Record<string, unknown>>(
    method: string,
    token: string,
    body?: Record<string, unknown>,
    opts: { formUrlEncoded?: boolean; signal?: AbortSignal } = {},
  ): Promise<T> {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
      let payloadBody: string | undefined;
      if (body !== undefined) {
        if (opts.formUrlEncoded) {
          headers["Content-Type"] = "application/x-www-form-urlencoded";
          const params = new URLSearchParams();
          for (const [k, v] of Object.entries(body)) {
            if (v !== undefined) params.set(k, String(v));
          }
          payloadBody = params.toString();
        } else {
          headers["Content-Type"] = "application/json; charset=utf-8";
          payloadBody = JSON.stringify(body);
        }
      }

      const res = await this.fetchFn(`${this.apiBase}/${method}`, {
        method: "POST",
        headers,
        ...(payloadBody !== undefined ? { body: payloadBody } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      const retryAfterHeader = res.headers.get("retry-after");
      const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : undefined;
      if (res.status === 429 && attempt < maxAttempts) {
        await this.sleepFn((Number.isFinite(retryAfter) ? retryAfter! : 1) * 1000, opts.signal);
        continue;
      }

      let data: { ok: boolean; error?: string } & T;
      try {
        data = (await res.json()) as typeof data;
      } catch {
        throw new SlackApiError(method, `HTTP ${res.status}`);
      }

      if (data.ok) return data;
      if (data.error === "ratelimited" && attempt < maxAttempts) {
        await this.sleepFn((Number.isFinite(retryAfter) ? retryAfter! : 1) * 1000, opts.signal);
        continue;
      }
      throw new SlackApiError(method, data.error ?? `HTTP ${res.status}`, retryAfter);
    }
    throw new SlackApiError(method, "ratelimited");
  }

  authTest(signal?: AbortSignal): Promise<{ user_id: string; team_id?: string; team?: string; user?: string }> {
    return this.call("auth.test", this.o.botToken, undefined, { signal });
  }

  openSocketConnection(signal?: AbortSignal): Promise<{ url: string }> {
    return this.call("apps.connections.open", this.o.appToken, undefined, { signal });
  }

  conversationsInfo(channel: string): Promise<{ channel: { id: string; name?: string; is_im?: boolean } }> {
    return this.call("conversations.info", this.o.botToken, { channel }, { formUrlEncoded: true });
  }

  conversationsOpen(users: string): Promise<{ channel: { id: string } }> {
    return this.call("conversations.open", this.o.botToken, { users });
  }

  chatPostMessage(params: {
    channel: string;
    text: string;
    thread_ts?: string;
    blocks?: unknown[];
    mrkdwn?: boolean;
  }): Promise<{ ts: string; channel: string }> {
    return this.call("chat.postMessage", this.o.botToken, params);
  }

  chatUpdate(params: {
    channel: string;
    ts: string;
    text: string;
    blocks?: unknown[];
  }): Promise<{ ts: string; channel: string }> {
    return this.call("chat.update", this.o.botToken, params);
  }

  chatDelete(channel: string, ts: string): Promise<{ ok: boolean }> {
    return this.call("chat.delete", this.o.botToken, { channel, ts });
  }

  chatPostEphemeral(params: {
    channel: string;
    user: string;
    text: string;
    thread_ts?: string;
  }): Promise<{ message_ts?: string }> {
    return this.call("chat.postEphemeral", this.o.botToken, params);
  }

  reactionsAdd(channel: string, timestamp: string, name: string): Promise<{ ok: boolean }> {
    return this.call("reactions.add", this.o.botToken, { channel, timestamp, name });
  }

  async uploadFile(params: {
    channelId: string;
    threadTs?: string;
    filename: string;
    bytes: Buffer | Uint8Array;
    initialComment?: string;
  }): Promise<string> {
    const raw = Buffer.isBuffer(params.bytes) ? params.bytes : Buffer.from(params.bytes);
    const ext = await this.call<{ upload_url: string; file_id: string }>(
      "files.getUploadURLExternal",
      this.o.botToken,
      { filename: params.filename, length: raw.length },
      { formUrlEncoded: true },
    );
    const up = await this.fetchFn(ext.upload_url, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body: new Uint8Array(raw),
    });
    if (!up.ok) throw new SlackApiError("files.upload", `HTTP ${up.status}`);
    await this.call("files.completeUploadExternal", this.o.botToken, {
      files: [{ id: ext.file_id, title: params.filename }],
      channel_id: params.channelId,
      ...(params.threadTs ? { thread_ts: params.threadTs } : {}),
      ...(params.initialComment ? { initial_comment: params.initialComment } : {}),
    });
    return ext.file_id;
  }

  async downloadFile(url: string): Promise<Buffer> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error(`Invalid Slack file URL: ${url}`);
    }
    const host = parsed.hostname.toLowerCase();
    const isSlackHost = parsed.protocol === "https:" && (host === "slack.com" || host.endsWith(".slack.com"));
    const isTestOrigin = this.customApiOrigin !== undefined && parsed.origin === this.customApiOrigin;
    if (!isSlackHost && !isTestOrigin) {
      throw new Error(`Refusing to send Slack bot token to non-Slack URL: ${url}`);
    }
    const res = await this.fetchFn(parsed.href, {
      headers: { Authorization: `Bearer ${this.o.botToken}` },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ct = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (ct === "text/html" || ct === "application/xhtml+xml") {
      await res.body?.cancel().catch(() => {});
      throw new Error("Slack file download returned HTML instead of a file");
    }
    return Buffer.from(await res.arrayBuffer());
  }
}
