import { createHash, timingSafeEqual } from "node:crypto";
import type { WebConfig } from "../config/load.ts";
import { ConfigError } from "../config/error.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import type { WebSessionStore } from "../store/db.ts";
import { ipInCidr, isLoopbackHost, isValidIp, sameIp } from "../utils/net.ts";

export { isLoopbackHost };

export const SESSION_COOKIE = "rho_session";
const COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/**
 * Validates `[web]` at `rho serve` startup (and when saving `[web]` settings):
 * - Refuses partial credentials (only one of RHO_WEB_USER / RHO_WEB_PASSWORD set).
 * - Refuses non-loopback listen addresses or non-empty `hosts`/`trusted_proxies` without both credentials.
 * - Warns when listening on a non-loopback address over plain HTTP.
 */
export function validateWebStartup(
  web: WebConfig,
  logger: Logger = defaultLog,
  env?: Readonly<Record<string, string | undefined>>,
): void {
  if (!web.enabled) return;
  const partialFromEnv = env && Boolean(env.RHO_WEB_USER) !== Boolean(env.RHO_WEB_PASSWORD)
    ? (env.RHO_WEB_USER ? "RHO_WEB_PASSWORD" : "RHO_WEB_USER")
    : undefined;
  const missing = web.missingCredential ?? partialFromEnv;
  if (missing) {
    throw new ConfigError(
      `web: only one WebUI credential is set; set both RHO_WEB_USER and RHO_WEB_PASSWORD in .env (missing ${missing})`,
    );
  }
  const loopback = isLoopbackHost(web.hostname);
  if (!loopback && !web.credentials) {
    throw new ConfigError(
      `web: listening on non-loopback address "${web.listen}" requires RHO_WEB_USER and RHO_WEB_PASSWORD in .env`,
    );
  }
  if (!web.credentials && (web.hosts.length > 0 || web.trustedProxies.length > 0)) {
    throw new ConfigError(
      "web: configuring [web] hosts or trusted_proxies requires RHO_WEB_USER and RHO_WEB_PASSWORD in .env",
    );
  }
  if (!loopback) {
    logger.warn(
      `web UI listening on ${web.listen} over plain HTTP; login passwords cross the network in the clear unless TLS is provided in front`,
      "web",
    );
  }
}

function sha256Buf(s: string): Buffer {
  return createHash("sha256").update(s, "utf8").digest();
}

/** Constant-time credential verification (hashes first so string lengths do not leak). */
export function verifyCredentials(
  username: string,
  password: string,
  expected: { user: string; password: string },
): boolean {
  const uOk = timingSafeEqual(sha256Buf(username), sha256Buf(expected.user));
  const pOk = timingSafeEqual(sha256Buf(password), sha256Buf(expected.password));
  return uOk && pOk;
}

export function loginCookieHeader(token: string, isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=${token}`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    `Max-Age=${COOKIE_MAX_AGE_SECONDS}`,
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

export function logoutCookieHeader(isHttps: boolean): string {
  const parts = [
    `${SESSION_COOKIE}=`,
    "HttpOnly",
    "SameSite=Strict",
    "Path=/",
    "Max-Age=0",
  ];
  if (isHttps) parts.push("Secure");
  return parts.join("; ");
}

function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k && !out.has(k)) out.set(k, v);
  }
  return out;
}

function extractForwardedClientIp(req: Request, trustedProxies: readonly string[]): string | undefined {
  const candidates: string[] = [];

  const xff = req.headers.get("x-forwarded-for");
  if (xff !== null) {
    const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0 || parts.some((p) => !isValidIp(p))) return undefined;
    // Walk right-to-left and pick the first hop that is not one of our trusted proxies.
    let picked = parts[0]!;
    for (let i = parts.length - 1; i >= 0; i--) {
      const ip = parts[i]!;
      if (!trustedProxies.some((tp) => sameIp(ip, tp))) {
        picked = ip;
        break;
      }
    }
    candidates.push(picked);
  }

  const realIp = req.headers.get("x-real-ip");
  if (realIp !== null) {
    const trimmed = realIp.trim();
    if (!trimmed || !isValidIp(trimmed)) return undefined;
    candidates.push(trimmed);
  }

  const fwd = req.headers.get("forwarded");
  if (fwd !== null) {
    const matches = [...fwd.matchAll(/for=([^;,\s]+)/gi)];
    const ips = matches.map((m) => m[1]!.replace(/^"|"$/g, "").replace(/^\[([^\]]+)\](?::\d+)?$/, "$1"));
    if (ips.length === 0 || ips.some((p) => !isValidIp(p))) return undefined;
    let picked = ips[0]!;
    for (let i = ips.length - 1; i >= 0; i--) {
      const ip = ips[i]!;
      if (!trustedProxies.some((tp) => sameIp(ip, tp))) {
        picked = ip;
        break;
      }
    }
    candidates.push(picked);
  }

  if (candidates.length === 0) return undefined;
  const first = candidates[0]!;
  if (candidates.some((ip) => !sameIp(first, ip))) return undefined;
  return first;
}

export interface ClientInfo {
  clientIp: string | undefined;
  isHttps: boolean;
  forwardedBlocked: boolean;
}

export function resolveClient(req: Request, remoteIp: string | undefined, web: WebConfig): ClientInfo {
  const hasForwarded =
    req.headers.has("x-forwarded-for") || req.headers.has("forwarded") || req.headers.has("x-real-ip");
  const fromTrustedProxy =
    remoteIp !== undefined && web.trustedProxies.some((tp) => sameIp(remoteIp, tp));

  if (!fromTrustedProxy) {
    return {
      clientIp: remoteIp,
      isHttps: false,
      // Any forwarded header from an untrusted sender revokes trusted_lan trust completely.
      forwardedBlocked: hasForwarded,
    };
  }

  const forwardedIp = hasForwarded ? extractForwardedClientIp(req, web.trustedProxies) : remoteIp;
  // Nearest trusted proxy appends its proto on the right.
  const proto = req.headers.get("x-forwarded-proto")?.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean).at(-1);
  return {
    clientIp: forwardedIp ?? remoteIp,
    isHttps: proto === "https",
    forwardedBlocked: hasForwarded && forwardedIp === undefined,
  };
}

export interface AuthStatus {
  authenticated: boolean;
  authRequired: boolean;
  trusted: boolean;
  isHttps: boolean;
  clientIp: string | undefined;
}

export function authorizeRequest(
  req: Request,
  remoteIp: string | undefined,
  web: WebConfig,
  sessions: WebSessionStore,
  now = Date.now(),
): AuthStatus {
  const client = resolveClient(req, remoteIp, web);
  if (!web.credentials) {
    return {
      authenticated: true,
      authRequired: false,
      trusted: true,
      isHttps: client.isHttps,
      clientIp: client.clientIp,
    };
  }

  const trustedLan =
    !client.forwardedBlocked &&
    client.clientIp !== undefined &&
    web.trustedLan.some((cidr) => ipInCidr(client.clientIp!, cidr));

  if (trustedLan) {
    return {
      authenticated: true,
      authRequired: true,
      trusted: true,
      isHttps: client.isHttps,
      clientIp: client.clientIp,
    };
  }

  const token = parseCookies(req.headers.get("cookie")).get(SESSION_COOKIE);
  const cookieOk = token ? sessions.verify(token, now) : false;
  return {
    authenticated: cookieOk,
    authRequired: true,
    trusted: false,
    isHttps: client.isHttps,
    clientIp: client.clientIp,
  };
}

function splitHostHeader(raw: string): { hostname: string; port?: number } | undefined {
  const s = raw.trim().toLowerCase();
  if (!s || /[\s/?#@]/.test(s)) return undefined;
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close < 2) return undefined;
    const hostname = s.slice(1, close);
    const rest = s.slice(close + 1);
    if (!rest) return { hostname };
    if (!rest.startsWith(":") || !/^\d+$/.test(rest.slice(1))) return undefined;
    return { hostname, port: Number(rest.slice(1)) };
  }
  const colon = s.indexOf(":");
  if (colon < 0) return { hostname: s };
  if (s.indexOf(":", colon + 1) >= 0) return undefined;
  const portStr = s.slice(colon + 1);
  if (!/^\d+$/.test(portStr)) return undefined;
  return { hostname: s.slice(0, colon), port: Number(portStr) };
}

/**
 * Host header check (stops DNS rebinding): allows only the listen address, `localhost`, `127.0.0.1`, `[::1]`,
 * and `[web] hosts`.
 */
export function isAllowedHost(hostHeader: string | null, web: WebConfig, boundPort: number): boolean {
  if (!hostHeader) return false;
  const parsed = splitHostHeader(hostHeader);
  if (!parsed) return false;

  const listenNorm = web.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const localNames = new Set(["localhost", "127.0.0.1", "::1", listenNorm]);
  if (localNames.has(parsed.hostname)) {
    if (parsed.port === undefined || parsed.port === boundPort) return true;
  }

  for (const h of web.hosts) {
    const allowed = splitHostHeader(h);
    if (!allowed) continue;
    if (allowed.port !== undefined) {
      if (allowed.hostname === parsed.hostname && allowed.port === parsed.port) return true;
    } else if (allowed.hostname === parsed.hostname) {
      return true;
    }
  }
  return false;
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "DELETE", "PATCH"]);

/**
 * Origin check (stops CSRF & cross-site WebSocket hijacking): every WebSocket upgrade and every
 * state-changing request must carry an `Origin` matching the request's own scheme and host.
 */
export function isAllowedOrigin(req: Request, hostHeader: string | null, isHttps: boolean): boolean {
  const isWs = req.headers.get("upgrade")?.toLowerCase() === "websocket";
  const needsOrigin = isWs || STATE_CHANGING_METHODS.has(req.method.toUpperCase());
  if (!needsOrigin) return true;
  if (!hostHeader) return false;
  const origin = req.headers.get("origin");
  if (!origin || origin === "null") return false;
  try {
    const u = new URL(origin);
    const expectedProto = isHttps ? "https:" : "http:";
    return u.protocol === expectedProto && u.host.toLowerCase() === hostHeader.toLowerCase();
  } catch {
    return false;
  }
}
