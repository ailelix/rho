import { expect, test } from "bun:test";
import { newSessionId, resolveId, shortIds } from "../../src/gateway/ids";

const ids = ["a3f9aa0000", "a3f2bb0000", "7c21cc0000"];

test("short ids are 4 characters unless that collides", () => {
  const s = shortIds(ids);
  expect([...ids.map((i) => s.get(i))]).toEqual(["a3f9", "a3f2", "7c21"]);
  const c = shortIds(["abcd1xxxx", "abcd2xxxx"]);
  expect(c.get("abcd1xxxx")).toBe("abcd1");
  expect(c.get("abcd2xxxx")).toBe("abcd2");
});

test("resolveId accepts a unique prefix of 4 or more", () => {
  expect(resolveId("a3f9", ids)).toEqual({ id: "a3f9aa0000" });
  expect(resolveId("a3f", ids)).toEqual({ error: "Give at least 4 characters of the session id." });
  expect(resolveId("zzzz", ids)).toEqual({ error: "No session zzzz." });
  expect(resolveId("abcd", ["abcd1xxxx", "abcd2xxxx"])).toEqual({ error: "abcd matches several sessions: abcd1, abcd2." });
});

test("newSessionId is unique hex", () => {
  const a = newSessionId();
  expect(a).toMatch(/^[0-9a-f]{32}$/);
  expect(newSessionId()).not.toBe(a);
});
