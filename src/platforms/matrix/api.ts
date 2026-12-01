export interface MatrixEvent {
  type: string;
  event_id?: string;
  sender?: string;
  state_key?: string;
  origin_server_ts?: number;
  content: Record<string, unknown>;
}

export interface MatrixJoinedRoom {
  state?: { events?: MatrixEvent[] };
  timeline?: { events?: MatrixEvent[]; limited?: boolean; prev_batch?: string };
  summary?: {
    "m.joined_member_count"?: number;
    "m.invited_member_count"?: number;
    "m.heroes"?: string[];
  };
}

export interface MatrixInvitedRoom {
  invite_state?: { events?: MatrixEvent[] };
}

export interface MatrixSyncResponse {
  next_batch: string;
  account_data?: { events?: MatrixEvent[] };
  rooms?: {
    join?: Record<string, MatrixJoinedRoom>;
    invite?: Record<string, MatrixInvitedRoom>;
    leave?: Record<string, unknown>;
  };
}

export class MatrixApiError extends Error {
  constructor(
    readonly method: string,
    readonly status: number,
    readonly errcode: string | undefined,
    readonly error: string,
    readonly retryAfterMs?: number,
  ) {
    super(`Matrix ${method} failed (${status}${errcode ? ` ${errcode}` : ""}): ${error}`);
  }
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

/** Verifies a homeserver URL by calling `GET /_matrix/client/versions`. */
export async function checkMatrixVersions(
  homeserver: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ versions: string[] }> {
  const base = homeserver.replace(/\/+$/, "");
  const res = await fetchFn(`${base}/_matrix/client/versions`);
  if (!res.ok) throw new MatrixApiError("versions", res.status, undefined, `HTTP ${res.status}`);
  const data = (await res.json()) as { versions?: string[] };
  if (!Array.isArray(data.versions)) {
    throw new MatrixApiError("versions", res.status, undefined, "unexpected /versions response");
  }
  return { versions: data.versions };
}

/** Logs in once with `m.login.password` to obtain an access token and device ID; the password is never kept. */
export async function loginWithPassword(
  homeserver: string,
  user: string,
  password: string,
  fetchFn: typeof fetch = fetch,
): Promise<{ accessToken: string; userId: string; deviceId?: string }> {
  const base = homeserver.replace(/\/+$/, "");
  const res = await fetchFn(`${base}/_matrix/client/v3/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "m.login.password",
      identifier: { type: "m.id.user", user },
      password,
      initial_device_display_name: "rho",
    }),
  });
  let data: { access_token?: string; user_id?: string; device_id?: string; errcode?: string; error?: string };
  try {
    data = (await res.json()) as typeof data;
  } catch {
    throw new MatrixApiError("login", res.status, undefined, `HTTP ${res.status}`);
  }
  if (!res.ok || !data.access_token || !data.user_id) {
    throw new MatrixApiError("login", res.status, data.errcode, data.error ?? `HTTP ${res.status}`);
  }
  return {
    accessToken: data.access_token,
    userId: data.user_id,
    ...(data.device_id ? { deviceId: data.device_id } : {}),
  };
}

export interface MatrixClientOptions {
  homeserver: string;
  accessToken: string;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const enc = encodeURIComponent;

export class MatrixClient {
  private readonly base: string;
  private readonly token: string;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(o: MatrixClientOptions) {
    this.base = o.homeserver.replace(/\/+$/, "");
    this.token = o.accessToken;
    this.fetchFn = o.fetch ?? fetch;
    this.sleepFn = o.sleep ?? defaultSleep;
  }

  private async request<T>(
    method: string,
    path: string,
    opts: { body?: unknown; signal?: AbortSignal; label?: string } = {},
  ): Promise<T> {
    const label = opts.label ?? `${method} ${path}`;
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` };
      let rawBody: string | undefined;
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        rawBody = JSON.stringify(opts.body);
      }
      const res = await this.fetchFn(`${this.base}${path}`, {
        method,
        headers,
        ...(rawBody !== undefined ? { body: rawBody } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });

      let data: Record<string, unknown> | undefined;
      try {
        data = (await res.json()) as Record<string, unknown>;
      } catch {
        data = undefined;
      }

      if (res.ok) return (data ?? {}) as T;

      const errcode = typeof data?.errcode === "string" ? data.errcode : undefined;
      const errText = typeof data?.error === "string" ? data.error : `HTTP ${res.status}`;
      const retryAfterMs = typeof data?.retry_after_ms === "number" ? data.retry_after_ms : undefined;

      if ((res.status === 429 || errcode === "M_LIMIT_EXCEEDED") && attempt < maxAttempts) {
        await this.sleepFn(retryAfterMs ?? 1000, opts.signal);
        continue;
      }
      throw new MatrixApiError(label, res.status, errcode, errText, retryAfterMs);
    }
    throw new MatrixApiError(label, 429, "M_LIMIT_EXCEEDED", "rate limit retries exhausted");
  }

  whoami(signal?: AbortSignal): Promise<{ user_id: string; device_id?: string }> {
    return this.request("GET", "/_matrix/client/v3/account/whoami", { signal, label: "whoami" });
  }

  getDisplayName(userId: string): Promise<{ displayname?: string }> {
    return this.request("GET", `/_matrix/client/v3/profile/${enc(userId)}/displayname`, { label: "displayname" });
  }

  resolveRoomAlias(alias: string, signal?: AbortSignal): Promise<{ room_id: string }> {
    return this.request("GET", `/_matrix/client/v3/directory/room/${enc(alias)}`, { signal, label: "resolveRoomAlias" });
  }

  sync(
    params: { since?: string; timeout?: number; filter?: Record<string, unknown> },
    signal?: AbortSignal,
  ): Promise<MatrixSyncResponse> {
    const qs = new URLSearchParams();
    if (params.since) qs.set("since", params.since);
    if (params.timeout !== undefined) qs.set("timeout", String(params.timeout));
    if (params.filter) qs.set("filter", JSON.stringify(params.filter));
    return this.request("GET", `/_matrix/client/v3/sync?${qs.toString()}`, { signal, label: "sync" });
  }

  joinRoom(roomIdOrAlias: string): Promise<{ room_id: string }> {
    return this.request("POST", `/_matrix/client/v3/join/${enc(roomIdOrAlias)}`, { body: {}, label: "join" });
  }

  leaveRoom(roomId: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/_matrix/client/v3/rooms/${enc(roomId)}/leave`, { body: {}, label: "leave" });
  }

  sendEvent(
    roomId: string,
    eventType: string,
    txnId: string,
    content: Record<string, unknown>,
  ): Promise<{ event_id: string }> {
    return this.request(
      "PUT",
      `/_matrix/client/v3/rooms/${enc(roomId)}/send/${enc(eventType)}/${enc(txnId)}`,
      { body: content, label: `send ${eventType}` },
    );
  }

  redactEvent(roomId: string, eventId: string, txnId: string, reason?: string): Promise<{ event_id?: string }> {
    return this.request(
      "PUT",
      `/_matrix/client/v3/rooms/${enc(roomId)}/redact/${enc(eventId)}/${enc(txnId)}`,
      { body: reason ? { reason } : {}, label: "redact" },
    );
  }

  setTyping(roomId: string, userId: string, typing: boolean, timeoutMs = 10_000): Promise<Record<string, unknown>> {
    return this.request(
      "PUT",
      `/_matrix/client/v3/rooms/${enc(roomId)}/typing/${enc(userId)}`,
      { body: typing ? { typing: true, timeout: timeoutMs } : { typing: false }, label: "typing" },
    );
  }

  getAccountData<T = Record<string, unknown>>(userId: string, type: string): Promise<T> {
    return this.request("GET", `/_matrix/client/v3/user/${enc(userId)}/account_data/${enc(type)}`, { label: `account_data ${type}` });
  }

  setAccountData(userId: string, type: string, content: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request("PUT", `/_matrix/client/v3/user/${enc(userId)}/account_data/${enc(type)}`, { body: content, label: `set account_data ${type}` });
  }

  createRoom(body: Record<string, unknown>): Promise<{ room_id: string }> {
    return this.request("POST", "/_matrix/client/v3/createRoom", { body, label: "createRoom" });
  }

  getJoinedMembers(roomId: string): Promise<{ joined: Record<string, { display_name?: string }> }> {
    return this.request("GET", `/_matrix/client/v3/rooms/${enc(roomId)}/joined_members`, { label: "joined_members" });
  }

  /** Downloads `mxc://<server>/<mediaId>` using v1.11+ authenticated media, falling back to `/_matrix/media/v3/` on 404. */
  async downloadMxc(mxcUrl: string): Promise<Buffer> {
    const m = /^mxc:\/\/([^/]+)\/(.+)$/.exec(mxcUrl);
    if (!m) throw new Error(`invalid mxc URL: ${mxcUrl}`);
    const [, serverName, mediaId] = m;
    const headers = { Authorization: `Bearer ${this.token}` };
    const authUrl = `${this.base}/_matrix/client/v1/media/download/${enc(serverName!)}/${enc(mediaId!)}`;
    let res = await this.fetchFn(authUrl, { headers });
    if (res.status === 404) {
      const legacyUrl = `${this.base}/_matrix/media/v3/download/${enc(serverName!)}/${enc(mediaId!)}`;
      res = await this.fetchFn(legacyUrl, { headers });
    }
    if (!res.ok) throw new MatrixApiError("downloadMedia", res.status, undefined, `HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  async uploadMedia(bytes: Buffer | Uint8Array, filename: string, contentType: string): Promise<{ content_uri: string }> {
    const raw = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const res = await this.fetchFn(`${this.base}/_matrix/media/v3/upload?filename=${enc(filename)}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.token}`,
        "Content-Type": contentType,
      },
      body: new Uint8Array(raw),
    });
    let data: { content_uri?: string; errcode?: string; error?: string };
    try {
      data = (await res.json()) as typeof data;
    } catch {
      throw new MatrixApiError("uploadMedia", res.status, undefined, `HTTP ${res.status}`);
    }
    if (!res.ok || !data.content_uri) {
      throw new MatrixApiError("uploadMedia", res.status, data.errcode, data.error ?? `HTTP ${res.status}`);
    }
    return { content_uri: data.content_uri };
  }
}
