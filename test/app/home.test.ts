import { expect, test } from "bun:test";
import { postToHomeChannels, SHUTDOWN_NOTICE } from "../../src/app/home.ts";
import type { Platform } from "../../src/gateway/platform.ts";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, setLevel() {} };

function platform(name: string, o: { home?: string; post?: (place: string, text: string) => Promise<string[]> } = {}): Platform & { posts: string[] } {
  const posts: string[] = [];
  return {
    name, posts,
    start: async () => {}, stop: async () => {}, messageTools: () => [], outgoing: () => undefined,
    ...(o.home !== undefined ? { homePlace: async () => o.home || undefined } : {}),
    post: o.post ?? (async (place, text) => { posts.push(`${place}|${text}`); return ["1"]; }),
  };
}

test("posts to each platform's home channel and skips platforms without one", async () => {
  const withHome = platform("discord", { home: "discord:channel-42" });
  const unset = platform("other", { home: "" });
  const none = platform("web");
  await postToHomeChannels([withHome, unset, none, undefined], SHUTDOWN_NOTICE, { log: quiet });
  expect(withHome.posts).toEqual(["discord:channel-42|⚠️ rho is shutting down..."]);
  expect(unset.posts).toEqual([]);
  expect(none.posts).toEqual([]);
});

test("a slow or failing platform neither throws nor holds up the rest past the timeout", async () => {
  const slow = platform("slow", { home: "slow:x", post: () => new Promise<string[]>(() => {}) });
  const broken = platform("broken", { home: "broken:x", post: async () => { throw new Error("down"); } });
  const fine = platform("fine", { home: "fine:x" });
  const started = Date.now();
  await postToHomeChannels([slow, broken, fine], "bye", { timeoutMs: 50, log: quiet });
  expect(Date.now() - started).toBeLessThan(1000);
  expect(fine.posts).toEqual(["fine:x|bye"]);
});
