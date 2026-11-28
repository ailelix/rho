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
});
