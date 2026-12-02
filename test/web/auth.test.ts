import { describe, expect, test } from "bun:test";
import type { WebConfig } from "../../src/config/load.ts";
import { openDb, WebSessionStore } from "../../src/store/db.ts";
import {
  authorizeRequest,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackHost,
  loginCookieHeader,
  logoutCookieHeader,
  validateWebStartup,
  verifyCredentials,
} from "../../src/web/auth.ts";

const webCfg = (over: Partial<WebConfig> = {}): WebConfig => ({
  enabled: true,
  listen: "127.0.0.1:7300",
  hostname: "127.0.0.1",
  port: 7300,
  trustedLan: [],
  trustedProxies: [],
  hosts: [],
  ...over,
});

describe("web startup validation", () => {
  test("loopback detection", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
    expect(isLoopbackHost("192.168.1.10")).toBe(false);
  });

  test("refuses non-loopback without both credentials even when trusted_lan is set", () => {
    expect(() => validateWebStartup(webCfg({ listen: "0.0.0.0:7300", hostname: "0.0.0.0", trustedLan: ["192.168.1.0/24"] }))).toThrow(
      /RHO_WEB_USER and RHO_WEB_PASSWORD/,
    );
  });

  test("refuses partial credentials and refuses hosts or trusted_proxies without credentials", () => {
    expect(() => validateWebStartup(webCfg({ missingCredential: "RHO_WEB_PASSWORD" }))).toThrow(/RHO_WEB_PASSWORD/);
    expect(() => validateWebStartup(webCfg(), undefined, { RHO_WEB_USER: "alice" })).toThrow(/RHO_WEB_PASSWORD/);
    expect(() => validateWebStartup(webCfg({ hosts: ["rho.example.com"] }))).toThrow(/RHO_WEB_USER and RHO_WEB_PASSWORD/);
    expect(() => validateWebStartup(webCfg({ trustedProxies: ["127.0.0.1"] }))).toThrow(/RHO_WEB_USER and RHO_WEB_PASSWORD/);
  });

  test("allows loopback without credentials and non-loopback with credentials (with clear-http warning)", () => {
    const warns: string[] = [];
    const logger = { debug() {}, info() {}, warn(m: string) { warns.push(m); }, error() {}, setLevel() {} };
    expect(() => validateWebStartup(webCfg(), logger)).not.toThrow();
    expect(warns).toHaveLength(0);

    expect(() =>
      validateWebStartup(webCfg({ listen: "0.0.0.0:7300", hostname: "0.0.0.0", credentials: { user: "u", password: "p" } }), logger),
    ).not.toThrow();
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain("plain HTTP");
  });
});

describe("auth, trusted networks, and proxy headers", () => {
  test("without credentials on loopback, requests need no login", () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const req = new Request("http://127.0.0.1:7300/api/auth/me");
    expect(authorizeRequest(req, "127.0.0.1", webCfg(), sessions)).toEqual({
      authenticated: true,
      authRequired: false,
      trusted: true,
      isHttps: false,
      clientIp: "127.0.0.1",
    });
  });

  test("with credentials, loopback is NOT trusted by default unless listed in trusted_lan", () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const cfg = webCfg({ credentials: { user: "alice", password: "pw" } });
    const req = new Request("http://127.0.0.1:7300/api/chat");
    expect(authorizeRequest(req, "127.0.0.1", cfg, sessions).authenticated).toBe(false);

    const cfgWithLoopback = webCfg({ credentials: { user: "alice", password: "pw" }, trustedLan: ["127.0.0.0/8"] });
    expect(authorizeRequest(req, "127.0.0.1", cfgWithLoopback, sessions)).toMatchObject({ authenticated: true, trusted: true });
  });

  test("forwarded headers from untrusted sender are NEVER trusted even if sender is in trusted_lan", () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const cfg = webCfg({
      credentials: { user: "alice", password: "pw" },
      trustedLan: ["127.0.0.0/8", "192.168.1.0/24"],
    });
    for (const header of ["x-forwarded-for", "forwarded", "x-real-ip"]) {
      const req = new Request("http://127.0.0.1:7300/api/chat", {
        headers: { [header]: header === "forwarded" ? "for=192.168.1.50" : "192.168.1.50" },
      });
      expect(authorizeRequest(req, "127.0.0.1", cfg, sessions).authenticated).toBe(false);
    }
  });

  test("trusted proxy resolves real client IP and X-Forwarded-Proto", () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const cfg = webCfg({
      credentials: { user: "alice", password: "pw" },
      trustedLan: ["10.0.0.0/8"],
      trustedProxies: ["127.0.0.1"],
    });

    // Real client in trusted_lan over HTTPS proxy.
    const lanReq = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "10.1.2.3", "x-forwarded-proto": "https" },
    });
    expect(authorizeRequest(lanReq, "127.0.0.1", cfg, sessions)).toEqual({
      authenticated: true,
      authRequired: true,
      trusted: true,
      isHttps: true,
      clientIp: "10.1.2.3",
    });

    // Real client outside trusted_lan requires cookie even though proxy IP is 127.0.0.1.
    const pubReq = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "203.0.113.9, 127.0.0.1", "x-forwarded-proto": "https" },
    });
    expect(authorizeRequest(pubReq, "127.0.0.1", cfg, sessions)).toMatchObject({
      authenticated: false,
      authRequired: true,
      trusted: false,
      isHttps: true,
      clientIp: "203.0.113.9",
    });

    // IPv4-mapped IPv6 remote IP matches IPv4 trusted_proxies & trusted_lan.
    expect(authorizeRequest(lanReq, "::ffff:127.0.0.1", cfg, sessions)).toMatchObject({
      authenticated: true,
      trusted: true,
      clientIp: "10.1.2.3",
    });

    // Non-v4-mapped IPv6 with ::ffff:a.b.c.d suffix is NOT treated as IPv4.
    const fakeMapped = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "2001:db8::ffff:10.1.2.3" },
    });
    expect(authorizeRequest(fakeMapped, "127.0.0.1", cfg, sessions)).toMatchObject({
      authenticated: false,
      trusted: false,
    });

    // Conflicting forwarding headers block trusted_lan.
    const conflictReq = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "10.1.2.3", "x-real-ip": "203.0.113.9" },
    });
    expect(authorizeRequest(conflictReq, "127.0.0.1", cfg, sessions)).toMatchObject({
      authenticated: false,
      trusted: false,
    });

    const conflictFwd = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "10.1.2.3", forwarded: "for=203.0.113.9" },
    });
    expect(authorizeRequest(conflictFwd, "127.0.0.1", cfg, sessions)).toMatchObject({
      authenticated: false,
      trusted: false,
    });

    // Agreeing forwarding headers still trust.
    const agreeReq = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "10.1.2.3", "x-real-ip": "10.1.2.3", forwarded: "for=10.1.2.3" },
    });
    expect(authorizeRequest(agreeReq, "127.0.0.1", cfg, sessions)).toMatchObject({
      authenticated: true,
      trusted: true,
      clientIp: "10.1.2.3",
    });

    // x-forwarded-proto uses the rightmost value (nearest proxy).
    const protoDowngrade = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "10.1.2.3", "x-forwarded-proto": "https, http" },
    });
    expect(authorizeRequest(protoDowngrade, "127.0.0.1", cfg, sessions).isHttps).toBe(false);

    const protoUpgrade = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { "x-forwarded-for": "10.1.2.3", "x-forwarded-proto": "http, https" },
    });
    expect(authorizeRequest(protoUpgrade, "127.0.0.1", cfg, sessions).isHttps).toBe(true);
  });

  test("session cookie auth, constant-time verify, and Secure flag", () => {
    const db = openDb(":memory:");
    const sessions = new WebSessionStore(db);
    const cfg = webCfg({ credentials: { user: "alice", password: "pw" } });
    expect(verifyCredentials("alice", "pw", cfg.credentials!)).toBe(true);
    expect(verifyCredentials("alice", "wrong", cfg.credentials!)).toBe(false);
    expect(verifyCredentials("bob", "pw", cfg.credentials!)).toBe(false);

    const token = sessions.create(1000);
    const authed = new Request("http://127.0.0.1:7300/api/chat", {
      headers: { cookie: `foo=bar; rho_session=${token}` },
    });
    expect(authorizeRequest(authed, "127.0.0.1", cfg, sessions, 2000)).toMatchObject({
      authenticated: true,
      trusted: false,
    });

    expect(loginCookieHeader(token, false)).toContain("HttpOnly");
    expect(loginCookieHeader(token, false)).toContain("SameSite=Strict");
    expect(loginCookieHeader(token, false)).not.toContain("Secure");
    expect(loginCookieHeader(token, true)).toContain("Secure");
    expect(logoutCookieHeader(true)).toContain("Max-Age=0");
  });
});

describe("Host and Origin cross-site defences", () => {
  test("Host check allows listen address, localhost, 127.0.0.1, and configured hosts; blocks DNS rebinding", () => {
    const cfg = webCfg({ listen: "127.0.0.1:7300", hostname: "127.0.0.1", port: 7300, hosts: ["rho.example.com"] });
    expect(isAllowedHost("127.0.0.1:7300", cfg, 7300)).toBe(true);
    expect(isAllowedHost("localhost:7300", cfg, 7300)).toBe(true);
    expect(isAllowedHost("[::1]:7300", cfg, 7300)).toBe(true);
    expect(isAllowedHost("rho.example.com", cfg, 7300)).toBe(true);
    expect(isAllowedHost("rho.example.com:443", cfg, 7300)).toBe(true);
    expect(isAllowedHost("evil.example.com:7300", cfg, 7300)).toBe(false);
    expect(isAllowedHost("127.0.0.1:9999", cfg, 7300)).toBe(false);
    expect(isAllowedHost(null, cfg, 7300)).toBe(false);
  });

  test("Origin check enforces same origin on WS and state-changing requests", () => {
    const postSame = new Request("http://127.0.0.1:7300/api/x", {
      method: "POST",
      headers: { host: "127.0.0.1:7300", origin: "http://127.0.0.1:7300" },
    });
    expect(isAllowedOrigin(postSame, "127.0.0.1:7300", false)).toBe(true);

    const postCross = new Request("http://127.0.0.1:7300/api/x", {
      method: "POST",
      headers: { host: "127.0.0.1:7300", origin: "http://evil.com" },
    });
    expect(isAllowedOrigin(postCross, "127.0.0.1:7300", false)).toBe(false);

    const postNoOrigin = new Request("http://127.0.0.1:7300/api/x", {
      method: "POST",
      headers: { host: "127.0.0.1:7300" },
    });
    expect(isAllowedOrigin(postNoOrigin, "127.0.0.1:7300", false)).toBe(false);

    const wsSame = new Request("http://rho.example.com/ws", {
      method: "GET",
      headers: { host: "rho.example.com", upgrade: "websocket", origin: "https://rho.example.com" },
    });
    expect(isAllowedOrigin(wsSame, "rho.example.com", true)).toBe(true);

    const wsBad = new Request("http://rho.example.com/ws", {
      method: "GET",
      headers: { host: "rho.example.com", upgrade: "websocket", origin: "https://attacker.com" },
    });
    expect(isAllowedOrigin(wsBad, "rho.example.com", true)).toBe(false);

    // GET (non-WS) needs no Origin check.
    const plainGet = new Request("http://127.0.0.1:7300/", { method: "GET", headers: { host: "127.0.0.1:7300" } });
    expect(isAllowedOrigin(plainGet, "127.0.0.1:7300", false)).toBe(true);
  });
});
