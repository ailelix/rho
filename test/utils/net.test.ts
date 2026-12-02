import { describe, expect, test } from "bun:test";
import { ipInCidr, isLoopbackHost, isValidIp, parseCidr, parseIp, sameIp } from "../../src/utils/net.ts";

describe("net utils", () => {
  test("only ::ffff:0:0/96 is IPv4-mapped", () => {
    expect(parseIp("::ffff:192.168.1.1")?.version).toBe(4);
    expect(parseIp("2001:db8::ffff:192.168.1.1")?.version).toBe(6);
    expect(sameIp("2001:db8::ffff:192.168.1.1", "192.168.1.1")).toBe(false);
    expect(ipInCidr("2001:db8::ffff:192.168.1.1", "192.168.1.0/24")).toBe(false);
  });

  test("parseCidr handles IPv4-mapped IPv6 prefixes accurately", () => {
    expect(parseCidr("::ffff:10.0.0.0/104")).toEqual({ version: 4, network: 0x0a000000n, prefix: 8 });
    expect(ipInCidr("10.1.2.3", "::ffff:10.0.0.0/104")).toBe(true);
    expect(ipInCidr("::ffff:10.1.2.3", "::ffff:10.0.0.0/104")).toBe(true);

    const wide = parseCidr("::ffff:10.0.0.0/8");
    expect(wide?.version).toBe(6);
    expect(wide?.prefix).toBe(8);
    expect(ipInCidr("10.1.2.3", "::ffff:10.0.0.0/8")).toBe(false);
  });

  test("requires brackets in pairs", () => {
    expect(parseIp("[127.0.0.1]")).toEqual({ version: 4, value: 0x7f000001n });
    expect(parseIp("[::1]")).toEqual({ version: 6, value: 1n });
    for (const bad of ["[127.0.0.1", "127.0.0.1]", "[::1", "::1]"]) {
      expect(parseIp(bad)).toBeUndefined();
      expect(isValidIp(bad)).toBe(false);
      expect(isLoopbackHost(bad)).toBe(false);
      expect(parseCidr(`${bad}/8`)).toBeUndefined();
    }
  });
});
