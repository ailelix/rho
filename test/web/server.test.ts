import { afterEach, describe, expect, test } from "bun:test";
import type { WebConfig } from "../../src/config/load.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import { WebServer } from "../../src/web/server.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };

const webCfg = (over: Partial<WebConfig> = {}): WebConfig => ({
  enabled: true,
  listen: "127.0.0.1:0",
  hostname: "127.0.0.1",
  port: 0,
  trustedLan: [],
  trustedProxies: [],
  hosts: [],
  ...over,
});

const servers: WebServer[] = [];
afterEach(async () => {
  while (servers.length) await servers.pop()!.stop();
});

describe("WebServer HTTP, auth, static assets, and cross-site guards", () => {
  test("serves embedded SPA assets and handles login/session/logout flow", async () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const srv = new WebServer({
      web: webCfg({ credentials: { user: "alice", password: "pw" } }),
      sessions,
      log: quiet,
      onApi: async ({ url }) => {
        if (url.pathname === "/api/ping") return new Response(JSON.stringify({ ok: true }), { headers: { "Content-Type": "application/json" } });
        return undefined;
      },
    });
    srv.start();
    servers.push(srv);

    // 1. Root HTML loads even when unauthenticated.
    const rootRes = await fetch(`${srv.url}/`);
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toContain("text/html");
    const html = await rootRes.text();
    expect(html).toContain('<div id="app"></div>');

    // 2. Unauthenticated /api/auth/me says authenticated=false; /api/ping gives 401.
    const me0 = await (await fetch(`${srv.url}/api/auth/me`)).json();
    expect(me0).toMatchObject({ authenticated: false, authRequired: true, trusted: false });
    expect((await fetch(`${srv.url}/api/ping`)).status).toBe(401);

    // 3. Cross-origin POST is rejected with 403.
    const csrfRes = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://evil.example" },
      body: JSON.stringify({ username: "alice", password: "pw" }),
    });
    expect(csrfRes.status).toBe(403);

    // 4. Bad Host header is rejected with 403 (DNS rebinding defence).
    const rebindRes = await fetch(`${srv.url}/api/auth/me`, {
      headers: { Host: "evil.example:7300" },
    });
    expect(rebindRes.status).toBe(403);

    // 5. Wrong password gives 401; correct password sets HttpOnly SameSite=Strict cookie.
    const badLogin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url },
      body: JSON.stringify({ username: "alice", password: "nope" }),
    });
    expect(badLogin.status).toBe(401);

    const okLogin = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url },
      body: JSON.stringify({ username: "alice", password: "pw" }),
    });
    expect(okLogin.status).toBe(200);
    const cookie = okLogin.headers.get("set-cookie")!;
    expect(cookie).toContain("rho_session=");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Strict");
    const cookiePair = cookie.split(";")[0]!;

    // 6. Authenticated request with cookie reaches /api/ping.
    const pingRes = await fetch(`${srv.url}/api/ping`, { headers: { Cookie: cookiePair } });
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ ok: true });

    // 7. Logout invalidates the session in rho.db.
    const logoutRes = await fetch(`${srv.url}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: cookiePair, Origin: srv.url },
    });
    expect(logoutRes.status).toBe(200);
    expect((await fetch(`${srv.url}/api/ping`, { headers: { Cookie: cookiePair } })).status).toBe(401);
  });

  test("media requires the same authentication as the rest of the web UI", async () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const srv = new WebServer({
      web: webCfg({ credentials: { user: "alice", password: "pw" } }),
      sessions,
      log: quiet,
      onMedia: async () => new Response("image bytes", { headers: { "Content-Type": "image/png" } }),
    });
    srv.start();
    servers.push(srv);

    const url = `${srv.url}/media/${"a".repeat(64)}`;
    expect((await fetch(url)).status).toBe(401);

    const login = await fetch(`${srv.url}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: srv.url },
      body: JSON.stringify({ username: "alice", password: "pw" }),
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
    const authed = await fetch(url, { headers: { Cookie: cookie } });
    expect(authed.status).toBe(200);
    expect(authed.headers.get("content-type")).toBe("image/png");
  });

  test("logout and credential revocation close authenticated WebSocket connections", async () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const srv = new WebServer({
      web: webCfg({ credentials: { user: "alice", password: "pw" } }),
      sessions,
      ws: {},
      log: quiet,
    });
    srv.start();
    servers.push(srv);

    const login = async () => {
      const res = await fetch(`${srv.url}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: srv.url },
        body: JSON.stringify({ username: "alice", password: "pw" }),
      });
      return res.headers.get("set-cookie")!.split(";")[0]!;
    };
    const c1 = await login();
    const c2 = await login();

    const wsUrl = `${srv.url.replace("http://", "ws://")}/ws`;
    const openWs = (cookie: string) => new Promise<{ ws: WebSocket; closed: Promise<CloseEvent> }>((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: srv.url, Cookie: cookie } } as unknown as string[]);
      const closed = new Promise<CloseEvent>((resClose) => {
        ws.addEventListener("close", (ev) => resClose(ev), { once: true });
      });
      ws.addEventListener("open", () => resolve({ ws, closed }), { once: true });
      ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
    });

    const s1 = await openWs(c1);
    const s2 = await openWs(c2);

    // Logging out c1 closes s1, while s2 remains open.
    await fetch(`${srv.url}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: c1, Origin: srv.url },
    });
    await s1.closed;
    expect(s1.ws.readyState).toBe(WebSocket.CLOSED);
    expect(s2.ws.readyState).toBe(WebSocket.OPEN);

    // Credential revocation closes s2 as well.
    sessions.revokeAll();
    srv.closeAuthenticatedSockets();
    await s2.closed;
    expect(s2.ws.readyState).toBe(WebSocket.CLOSED);
  });

  test("/hook/ reaches the webhook handler without a login cookie, and bad Host still gets 403", async () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const seen: string[] = [];
    const srv = new WebServer({
      web: webCfg({ credentials: { user: "alice", password: "pw" } }),
      sessions,
      log: quiet,
      webhook: {
        handle: async (_req, url) => {
          if (!url.pathname.startsWith("/hook/")) return undefined;
          seen.push(url.pathname);
          return new Response(JSON.stringify({ ok: true }), { status: 202, headers: { "Content-Type": "application/json" } });
        },
      },
    });
    srv.start();
    servers.push(srv);

    const res = await fetch(`${srv.url}/hook/entry-1`, {
      method: "POST",
      headers: { Origin: "http://external.example" },
      body: "event",
    });
    expect(res.status).toBe(202);
    expect(seen).toEqual(["/hook/entry-1"]);

    const badHost = await fetch(`${srv.url}/hook/entry-1`, {
      method: "POST",
      headers: { Host: "evil.example:7300" },
      body: "event",
    });
    expect(badHost.status).toBe(403);
    expect(seen).toEqual(["/hook/entry-1"]);
  });
});
