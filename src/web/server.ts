import type { Server, ServerWebSocket } from "bun";
import type { WebConfig } from "../config/load.ts";
import { pickLanguage } from "../i18n/index.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { hashWebToken, type WebSessionStore } from "../store/db.ts";
import { WEB_ASSETS, type EmbeddedAsset } from "./assets.generated.ts";
import {
  authorizeRequest,
  isAllowedHost,
  isAllowedOrigin,
  loginCookieHeader,
  logoutCookieHeader,
  SESSION_COOKIE,
  verifyCredentials,
  type AuthStatus,
} from "./auth.ts";

export interface WebSocketData {
  clientIp?: string;
  /** SHA-256 hex digest of the session cookie token that authenticated this WS upgrade, if any. */
  sessionTokenHash?: string;
}

export interface WebRequestContext {
  req: Request;
  url: URL;
  auth: AuthStatus;
}

export interface WebServerOptions {
  web: WebConfig;
  sessions: WebSessionStore;
  assets?: Record<string, EmbeddedAsset>;
  onApi?(ctx: WebRequestContext): Promise<Response | undefined>;
  /** Serves authenticated `/media/<sha256>` image URLs. */
  onMedia?(ctx: WebRequestContext): Promise<Response | undefined>;
  /** A2A's own routes and Bearer-token auth; checked after the Host gate and before the cookie login/Origin checks. */
  a2a?: { handle(req: Request, url: URL): Promise<Response | undefined> };
  /** Webhook trigger handler (`/hook/<id>`) with per-entry token auth; checked right after A2A. */
  webhook?: { handle(req: Request, url: URL): Promise<Response | undefined> };
  ws?: {
    open?(ws: ServerWebSocket<WebSocketData>): void;
    message?(ws: ServerWebSocket<WebSocketData>, message: string | Buffer): void;
    close?(ws: ServerWebSocket<WebSocketData>): void;
  };
  log?: Logger;
  now?: () => number;
}

export function decodeParam(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function cookieValue(req: Request, name: string): string | undefined {
  const raw = req.headers.get("cookie");
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export class WebServer {
  private server: Server<WebSocketData> | undefined;
  private readonly assets: Record<string, EmbeddedAsset>;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly sockets = new Set<ServerWebSocket<WebSocketData>>();

  constructor(private readonly o: WebServerOptions) {
    this.assets = o.assets ?? WEB_ASSETS;
    this.log = o.log ?? defaultLog;
    this.now = o.now ?? Date.now;
  }

  get port(): number {
    return this.server?.port ?? this.o.web.port;
  }

  get url(): string {
    const host = this.o.web.hostname.includes(":") ? `[${this.o.web.hostname}]` : this.o.web.hostname;
    return `http://${host}:${this.port}`;
  }

  start(): void {
    if (this.server) return;
    const { web, sessions } = this.o;
    this.server = Bun.serve<WebSocketData>({
      hostname: web.hostname,
      port: web.port,
      fetch: async (req, server) => {
        const remoteIp = server.requestIP(req)?.address;
        const hostHeader = req.headers.get("host");
        const boundPort = server.port ?? web.port;
        if (!isAllowedHost(hostHeader, web, boundPort)) {
          return json({ error: "Forbidden host" }, 403);
        }

        const url = new URL(req.url);

        // A2A authenticates with its own Bearer token, so it bypasses the cookie login and the browser Origin rule.
        if (this.o.a2a) {
          const res = await this.o.a2a.handle(req, url);
          if (res) return res;
        }
        // Webhooks authenticate per entry with their own token, so they bypass cookie login and browser Origin checks.
        if (this.o.webhook && url.pathname.startsWith("/hook/")) {
          const res = await this.o.webhook.handle(req, url);
          if (res) return res;
        }

        const auth = authorizeRequest(req, remoteIp, web, sessions, this.now());
        if (!isAllowedOrigin(req, hostHeader, auth.isHttps)) {
          return json({ error: "Forbidden origin" }, 403);
        }

        if (url.pathname === "/ws") {
          if (!this.o.ws) return new Response("WebSocket unavailable", { status: 404 });
          if (!auth.authenticated) return json({ error: "Unauthorized" }, 401);
          const token = auth.authRequired && !auth.trusted ? cookieValue(req, SESSION_COOKIE) : undefined;
          const sessionTokenHash = token ? hashWebToken(token) : undefined;
          const upgraded = server.upgrade(req, {
            data: {
              ...(auth.clientIp ? { clientIp: auth.clientIp } : {}),
              ...(sessionTokenHash ? { sessionTokenHash } : {}),
            },
          });
          return upgraded ? undefined : new Response("WebSocket upgrade failed", { status: 400 });
        }

        if (url.pathname === "/api/auth/me" && req.method === "GET") {
          return json({
            authenticated: auth.authenticated,
            authRequired: auth.authRequired,
            trusted: auth.trusted,
            language: pickLanguage(req.headers.get("accept-language")),
          });
        }

        if (url.pathname === "/api/auth/login" && req.method === "POST") {
          if (!web.credentials) return json({ ok: true, authRequired: false });
          let body: { username?: unknown; password?: unknown };
          try {
            body = (await req.json()) as { username?: unknown; password?: unknown };
          } catch {
            return json({ error: "Invalid JSON" }, 400);
          }
          if (typeof body.username !== "string" || typeof body.password !== "string") {
            return json({ error: "username and password are required" }, 400);
          }
          if (!verifyCredentials(body.username, body.password, web.credentials)) {
            return json({ error: "Invalid credentials" }, 401);
          }
          const token = sessions.create(this.now());
          return json(
            { ok: true },
            200,
            { "Set-Cookie": loginCookieHeader(token, auth.isHttps) },
          );
        }

        if (url.pathname === "/api/auth/logout" && req.method === "POST") {
          const token = cookieValue(req, SESSION_COOKIE);
          if (token) {
            sessions.delete(token);
            this.closeSocketsForToken(token);
          }
          return json(
            { ok: true },
            200,
            { "Set-Cookie": logoutCookieHeader(auth.isHttps) },
          );
        }

        // Media is part of the chat, not an asset: the same authentication as /api, and no SPA fallback.
        if (url.pathname.startsWith("/media/")) {
          if (!auth.authenticated) return json({ error: "Unauthorized" }, 401);
          const res = await this.o.onMedia?.({ req, url, auth });
          return res ?? new Response("Not Found", { status: 404 });
        }

        if (url.pathname.startsWith("/api/")) {
          if (!auth.authenticated) return json({ error: "Unauthorized" }, 401);
          if (this.o.onApi) {
            const res = await this.o.onApi({ req, url, auth });
            if (res) return res;
          }
          return json({ error: "Not found" }, 404);
        }

        if (req.method !== "GET" && req.method !== "HEAD") {
          return new Response("Method Not Allowed", { status: 405 });
        }

        const assetKey = url.pathname === "/" ? "/index.html" : url.pathname;
        const direct = this.assets[assetKey];
        if (direct) {
          const cache = assetKey.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
          return new Response(Bun.file(direct.path), {
            headers: { "Content-Type": direct.mime, "Cache-Control": cache },
          });
        }

        // SPA navigation fallback for non-file HTML paths.
        const index = this.assets["/index.html"];
        if (index && !url.pathname.includes(".")) {
          return new Response(Bun.file(index.path), {
            headers: { "Content-Type": index.mime, "Cache-Control": "no-cache" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
      websocket: {
        maxPayloadLength: 64 * 1024 * 1024,
        open: (ws) => {
          this.sockets.add(ws);
          this.o.ws?.open?.(ws);
        },
        message: (ws, message) => this.o.ws?.message?.(ws, message),
        close: (ws) => {
          this.sockets.delete(ws);
          this.o.ws?.close?.(ws);
        },
      },
    });
    this.log.info(`web UI listening on ${this.url}`, "web");
  }

  /** Closes open WebSocket connections authenticated by `token` (e.g. on logout). */
  closeSocketsForToken(token: string): void {
    const hash = hashWebToken(token);
    for (const ws of [...this.sockets]) {
      if (ws.data?.sessionTokenHash !== hash) continue;
      this.sockets.delete(ws);
      try { ws.close(4001, "Session revoked"); } catch { /* already closed */ }
    }
  }

  /** Closes all open WebSocket connections authenticated via session cookies (e.g. on credential change). */
  closeAuthenticatedSockets(): void {
    for (const ws of [...this.sockets]) {
      if (ws.data?.sessionTokenHash === undefined) continue;
      this.sockets.delete(ws);
      try { ws.close(4001, "Credentials changed"); } catch { /* already closed */ }
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    this.sockets.clear();
    await this.server.stop(true);
    this.server = undefined;
  }
}
