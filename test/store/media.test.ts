import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MediaCache } from "../../src/store/media.ts";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function cacheDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rho-media-"));
  dirs.push(dir);
  return join(dir, "media");
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("caches images by content hash and serves them with an immutable cache header", async () => {
  const dir = cacheDir();
  const cache = new MediaCache(dir);
  const bytes = Buffer.from("fake png bytes");
  const url = await cache.putImageBase64(bytes.toString("base64"), "image/png");
  expect(url).toBe(`/media/${sha(bytes)}`);

  // The same image stored again is one file.
  expect(await cache.putImageBase64(bytes.toString("base64"), "image/png")).toBe(url);
  const hit = await cache.resolve(sha(bytes));
  expect(hit?.mime).toBe("image/png");
  expect(hit?.size).toBe(bytes.length);

  const res = await cache.serve(sha(bytes));
  expect(res?.status).toBe(200);
  expect(res?.headers.get("content-type")).toBe("image/png");
  expect(res?.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  expect(await res!.text()).toBe("fake png bytes");
});

test("refuses formats that could run script and malformed or missing hashes", async () => {
  const cache = new MediaCache(cacheDir());
  expect(await cache.putImageBase64(Buffer.from("<svg/>").toString("base64"), "image/svg+xml")).toBeUndefined();
  expect(await cache.putImageBase64("", "image/png")).toBeUndefined();
  expect(await cache.resolve("not-a-hash")).toBeUndefined();
  expect(await cache.serve("not-a-hash")).toBeUndefined();
  expect(await cache.serve("a".repeat(64))).toBeUndefined();
});

test("prunes by file cap, keeping the store bounded", async () => {
  const cache = new MediaCache(cacheDir(), { maxFiles: 1 });
  const a = Buffer.from("first image");
  const b = Buffer.from("second image");
  const ua = await cache.putImageBase64(a.toString("base64"), "image/png");
  const ub = await cache.putImageBase64(b.toString("base64"), "image/png");
  expect(ua).not.toBe(ub);

  await cache.prune();
  const hits = [await cache.resolve(sha(a)), await cache.resolve(sha(b))].filter(Boolean);
  expect(hits).toHaveLength(1);
});

test("prunes files past the age cap", async () => {
  const dir = cacheDir();
  const cache = new MediaCache(dir, { maxAgeMs: 0, now: () => Date.now() + 1 });
  const bytes = Buffer.from("old image");
  await cache.putImageBase64(bytes.toString("base64"), "image/png");
  await cache.prune();
  expect(await cache.resolve(sha(bytes))).toBeUndefined();
  expect(() => statSync(join(dir, `${sha(bytes)}.png`))).toThrow();
});
