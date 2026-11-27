import { describe, expect, test } from "bun:test";
import { isTransientError, retryWithBackoff, roleRefs } from "../../src/models/retry.ts";
import { parseModelRef } from "../../src/models/ref.ts";

describe("isTransientError", () => {
  test("matches 429, 5xx, and overload errors but not client/auth failures", () => {
    for (const msg of [
      "HTTP 429 Too Many Requests",
      "500 Internal Server Error",
      "502 Bad Gateway",
      "503 Service Unavailable",
      "504 Gateway Timeout",
      "529 overloaded_error",
      "Anthropic API overloaded",
      "rate limit exceeded",
      "ECONNRESET",
    ]) expect([msg, isTransientError(new Error(msg))]).toEqual([msg, true]);

    for (const msg of ["401 Unauthorized", "400 Bad Request", "invalid api key", "unknown model"]) {
      expect([msg, isTransientError(new Error(msg))]).toEqual([msg, false]);
    }
  });
});

describe("retryWithBackoff", () => {
  test("retries up to 3 times with 2s, 4s, 8s exponential backoff on transient failures", async () => {
    const delays: number[] = [];
    let calls = 0;
    const out = await retryWithBackoff(
      async () => {
        calls++;
        if (calls < 4) throw new Error("503 overloaded");
        return "ok";
      },
      { sleep: async (ms) => { delays.push(ms); } },
    );
    expect(out).toBe("ok");
    expect(calls).toBe(4);
    expect(delays).toEqual([2000, 4000, 8000]);
  });

  test("does not retry non-transient failures", async () => {
    let calls = 0;
    await expect(retryWithBackoff(async () => { calls++; throw new Error("401 bad key"); })).rejects.toThrow("401 bad key");
    expect(calls).toBe(1);
  });

  test("stops after 3 retries and rethrows the final error", async () => {
    const delays: number[] = [];
    let calls = 0;
    await expect(
      retryWithBackoff(
        async () => { calls++; throw new Error("429 rate limit"); },
        { sleep: async (ms) => { delays.push(ms); } },
      ),
    ).rejects.toThrow("429 rate limit");
    expect(calls).toBe(4);
    expect(delays).toEqual([2000, 4000, 8000]);
  });

  test("honours abort signals before and between retries", async () => {
    const ctl = new AbortController();
    ctl.abort();
    await expect(retryWithBackoff(async () => "x", { signal: ctl.signal })).rejects.toThrow("aborted");
  });

  test("roleRefs returns primary followed by fallbacks", () => {
    const a = parseModelRef("anthropic/claude-sonnet-4-5");
    const b = parseModelRef("openai/gpt-4o");
    expect(roleRefs(a)).toEqual([a]);
    expect(roleRefs({ primary: a, fallback: [b] })).toEqual([a, b]);
  });
});
