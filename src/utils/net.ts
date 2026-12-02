/**
 * IPv4/IPv6 parsing, CIDR matching, and listen-address parsing shared by config validation and web auth.
 */

export type ParsedIp =
  | { version: 4; value: bigint }
  | { version: 6; value: bigint };

/** Parses an IPv4 dotted-quad into a 32-bit unsigned bigint, or undefined if invalid. */
function parseIpv4(raw: string): bigint | undefined {
  const parts = raw.split(".");
  if (parts.length !== 4) return undefined;
  let n = 0n;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    if (part.length > 1 && part.startsWith("0")) return undefined;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return undefined;
    n = (n << 8n) | BigInt(octet);
  }
  return n;
}

/** Parses an IPv6 address (with optional `::` compression, embedded IPv4, or `%zone`) into a 128-bit bigint. */
function parseIpv6(raw: string): bigint | undefined {
  const noZone = raw.replace(/%[^%]+$/, "");
  if (!noZone.includes(":")) return undefined;
  const halves = noZone.split("::");
  if (halves.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (side === "") return [];
    const parts = side.split(":");
    const words: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]!;
      if (p.includes(".")) {
        if (i !== parts.length - 1) return undefined;
        const v4 = parseIpv4(p);
        if (v4 === undefined) return undefined;
        words.push(Number((v4 >> 16n) & 0xffffn), Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(p)) return undefined;
        words.push(parseInt(p, 16));
      }
    }
    return words;
  };

  const left = parseSide(halves[0]!);
  if (!left) return undefined;
  const right = halves.length === 2 ? parseSide(halves[1]!) : [];
  if (!right) return undefined;

  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;

  const words = [...left, ...Array<number>(missing).fill(0), ...right];
  let out = 0n;
  for (const w of words) out = (out << 16n) | BigInt(w);
  return out;
}

const V4_MAPPED_PREFIX = 0xffff00000000n;
const V4_MAPPED_MASK = ((1n << 128n) - 1n) ^ 0xffffffffn;

function unwrapBrackets(raw: string): string | undefined {
  const s = raw.trim();
  if (s.startsWith("[") || s.endsWith("]")) {
    if (!(s.startsWith("[") && s.endsWith("]"))) return undefined;
    return s.slice(1, -1);
  }
  return s;
}

/** Parses an IPv4 or IPv6 literal, normalizing IPv4-mapped IPv6 (`::ffff:a.b.c.d`) to IPv4. */
export function parseIp(raw: string): ParsedIp | undefined {
  const s = unwrapBrackets(raw);
  if (s === undefined) return undefined;
  const v4 = parseIpv4(s);
  if (v4 !== undefined) return { version: 4, value: v4 };
  const v6 = parseIpv6(s);
  if (v6 === undefined) return undefined;
  if ((v6 & V4_MAPPED_MASK) === V4_MAPPED_PREFIX) {
    return { version: 4, value: v6 & 0xffffffffn };
  }
  return { version: 6, value: v6 };
}

export function isValidIp(raw: string): boolean {
  return parseIp(raw) !== undefined;
}

export interface ParsedCidr {
  version: 4 | 6;
  network: bigint;
  prefix: number;
}

export function parseCidr(raw: string): ParsedCidr | undefined {
  const slash = raw.indexOf("/");
  if (slash <= 0 || slash === raw.length - 1) return undefined;
  const addr = unwrapBrackets(raw.slice(0, slash));
  if (addr === undefined) return undefined;
  const bitsStr = raw.slice(slash + 1).trim();
  if (!/^\d{1,3}$/.test(bitsStr)) return undefined;
  const prefix = Number(bitsStr);

  const v4 = parseIpv4(addr);
  if (v4 !== undefined) {
    if (prefix < 0 || prefix > 32) return undefined;
    const shift = BigInt(32 - prefix);
    const network = prefix === 0 ? 0n : (v4 >> shift) << shift;
    return { version: 4, network, prefix };
  }

  const v6 = parseIpv6(addr);
  if (v6 === undefined || prefix < 0 || prefix > 128) return undefined;
  if ((v6 & V4_MAPPED_MASK) === V4_MAPPED_PREFIX && prefix >= 96) {
    const v4Prefix = prefix - 96;
    const v4Val = v6 & 0xffffffffn;
    const shift = BigInt(32 - v4Prefix);
    const network = v4Prefix === 0 ? 0n : (v4Val >> shift) << shift;
    return { version: 4, network, prefix: v4Prefix };
  }
  const shift = BigInt(128 - prefix);
  const network = prefix === 0 ? 0n : (v6 >> shift) << shift;
  return { version: 6, network, prefix };
}

export function isValidCidr(raw: string): boolean {
  return parseCidr(raw) !== undefined;
}

export function ipInCidr(ipStr: string, cidrStr: string): boolean {
  const ip = parseIp(ipStr);
  const cidr = parseCidr(cidrStr);
  if (!ip || !cidr || ip.version !== cidr.version) return false;
  if (cidr.prefix === 0) return true;
  const max = cidr.version === 4 ? 32 : 128;
  const shift = BigInt(max - cidr.prefix);
  return ((ip.value >> shift) << shift) === cidr.network;
}

export function sameIp(a: string, b: string): boolean {
  const pa = parseIp(a);
  const pb = parseIp(b);
  return !!pa && !!pb && pa.version === pb.version && pa.value === pb.value;
}

export function isLoopbackHost(hostname: string): boolean {
  const unwrapped = unwrapBrackets(hostname);
  if (unwrapped === undefined) return false;
  const h = unwrapped.toLowerCase();
  if (h === "localhost") return true;
  const ip = parseIp(h);
  if (!ip) return false;
  if (ip.version === 4) return (ip.value >> 24n) === 127n;
  return ip.value === 1n;
}

/** Parses `host:port` or `[ipv6]:port`. */
export function parseListenAddress(raw: string): { hostname: string; port: number } | undefined {
  const s = raw.trim();
  let hostname: string;
  let portStr: string;
  if (s.startsWith("[")) {
    const close = s.indexOf("]");
    if (close < 2 || s[close + 1] !== ":") return undefined;
    hostname = s.slice(1, close);
    portStr = s.slice(close + 2);
  } else {
    const colon = s.lastIndexOf(":");
    if (colon <= 0) return undefined;
    hostname = s.slice(0, colon);
    portStr = s.slice(colon + 1);
    if (hostname.includes(":")) return undefined;
  }
  if (!hostname || /\s/.test(hostname)) return undefined;
  if (!/^\d{1,5}$/.test(portStr)) return undefined;
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return undefined;
  return { hostname, port };
}
