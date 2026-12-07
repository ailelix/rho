import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

const sha256Hex = (token: string): string => createHash("sha256").update(token, "utf8").digest("hex");

/** Generates a 32-byte base64url webhook token and its SHA-256 hex digest. */
export function newWebhookToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: sha256Hex(token) };
}

/** Constant-time comparison between a plain webhook token and a stored SHA-256 hex digest. */
export function webhookTokenMatches(token: string, hash: string): boolean {
  const actual = Buffer.from(sha256Hex(token), "utf8");
  const expected = Buffer.from(hash, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
