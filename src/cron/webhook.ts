import type { Scheduler } from "./scheduler.ts";
import type { CronStore } from "./store.ts";
import { webhookTokenMatches } from "./webhook-token.ts";

const MAX_BODY_BYTES = 65536;

function json(data: unknown, status: number, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

function extractToken(req: Request, url: URL): string | undefined {
  const auth = req.headers.get("authorization");
  if (auth !== null) {
    const m = /^(\S+)\s+(.+)$/.exec(auth.trim());
    if (!m) return undefined;
    const scheme = m[1]!.toLowerCase();
    const rest = m[2]!.trim();
    if (scheme === "bearer") return rest || undefined;
    if (scheme === "basic") {
      const clean = rest.replace(/\s+/g, "");
      if (!clean || /[^A-Za-z0-9+/=]/.test(clean)) return undefined;
      const decoded = Buffer.from(clean, "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon < 0) return undefined;
      const pass = decoded.slice(colon + 1);
      return pass || undefined;
    }
    return undefined;
  }
  const q = url.searchParams.get("token");
  return q ? q : undefined;
}

async function readLimitedBody(req: Request, maxBytes: number): Promise<Uint8Array | "too_large"> {
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return "too_large";
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Handles `POST /hook/<entry id>` webhook trigger requests, authenticating per-entry via Bearer token,
 * Basic auth password, or `?token=` query parameter, and queuing valid UTF-8 payloads up to 64 KiB.
 */
export function webhookHandler(o: {
  store: CronStore;
  scheduler: { enqueueWebhook: Scheduler["enqueueWebhook"] };
}): { handle(req: Request, url: URL): Promise<Response | undefined> } {
  return {
    async handle(req: Request, url: URL): Promise<Response | undefined> {
      if (!url.pathname.startsWith("/hook/")) return undefined;
      if (req.method !== "POST") return json({ error: "Method Not Allowed" }, 405, { Allow: "POST" });

      const rawId = url.pathname.slice("/hook/".length);
      if (!rawId || rawId.includes("/")) return json({ error: "Unauthorized" }, 401);
      let entryId: string;
      try {
        entryId = decodeURIComponent(rawId);
      } catch {
        return json({ error: "Unauthorized" }, 401);
      }

      const entry = o.store.get(entryId);
      if (!entry || entry.schedule.kind !== "webhook" || !entry.webhookTokenHash) {
        return json({ error: "Unauthorized" }, 401);
      }

      const token = extractToken(req, url);
      if (!token || !webhookTokenMatches(token, entry.webhookTokenHash)) {
        return json({ error: "Unauthorized" }, 401);
      }

      if (entry.paused) {
        return json({ error: "paused" }, 409);
      }

      const cl = req.headers.get("content-length");
      if (cl !== null) {
        const len = Number(cl);
        if (Number.isFinite(len) && len > MAX_BODY_BYTES) {
          return json({ error: "Payload too large" }, 413);
        }
      }

      const bytes = await readLimitedBody(req, MAX_BODY_BYTES);
      if (bytes === "too_large") {
        return json({ error: "Payload too large" }, 413);
      }

      let payload: string;
      try {
        payload = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        return json({ error: "Unsupported Media Type" }, 415);
      }

      const enqueued = o.scheduler.enqueueWebhook(entry.id, payload);
      if (!enqueued.ok) {
        return json({ error: enqueued.error }, enqueued.status);
      }
      return json({ trigger: enqueued.triggerId, queued: enqueued.queued }, 202);
    },
  };
}
