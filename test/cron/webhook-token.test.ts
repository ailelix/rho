import { describe, expect, test } from "bun:test";
import { newWebhookToken, webhookTokenMatches } from "../../src/cron/webhook-token.ts";

describe("webhook tokens", () => {
  test("token is 43 base64url characters and matches its SHA-256 hash", () => {
    const { token, hash } = newWebhookToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookTokenMatches(token, hash)).toBe(true);
  });

  test("a different token or malformed hash does not match", () => {
    const a = newWebhookToken();
    const b = newWebhookToken();
    expect(webhookTokenMatches(b.token, a.hash)).toBe(false);
    expect(webhookTokenMatches(a.token, "short")).toBe(false);
    expect(webhookTokenMatches("", a.hash)).toBe(false);
  });
});
