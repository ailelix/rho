import type { Level } from "../log.ts";
import { isValidLogFilename, readLogSlice } from "../utils/log-file.ts";
import { json, type WebRequestContext } from "./server.ts";

const VALID_LEVELS = new Set<string>(["debug", "info", "warn", "error"]);

function parseNonNegInt(raw: string | null): number | undefined | "invalid" {
  if (raw === null || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) return "invalid";
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0) return "invalid";
  return n;
}

/** Read-only log viewer API (`GET /api/logs`). No download or delete endpoints. */
export async function handleLogsApi(ctx: WebRequestContext, logDir: string): Promise<Response | undefined> {
  if (ctx.url.pathname !== "/api/logs") return undefined;
  if (ctx.req.method !== "GET") return json({ error: "Method not allowed" }, 405);

  const file = ctx.url.searchParams.get("file") ?? undefined;
  if (file !== undefined && !isValidLogFilename(file)) {
    return json({ error: "Invalid log file name" }, 400);
  }
  const levelRaw = ctx.url.searchParams.get("level") ?? undefined;
  if (levelRaw !== undefined && levelRaw !== "" && !VALID_LEVELS.has(levelRaw)) {
    return json({ error: "Invalid log level" }, 400);
  }
  const before = parseNonNegInt(ctx.url.searchParams.get("before"));
  if (before === "invalid") return json({ error: "Invalid before offset" }, 400);
  const after = parseNonNegInt(ctx.url.searchParams.get("after"));
  if (after === "invalid") return json({ error: "Invalid after offset" }, 400);
  const limit = parseNonNegInt(ctx.url.searchParams.get("limit"));
  if (limit === "invalid" || limit === 0) return json({ error: "Invalid limit" }, 400);
  const q = ctx.url.searchParams.get("q") ?? undefined;

  const result = await readLogSlice(logDir, {
    ...(file ? { file } : {}),
    ...(levelRaw ? { level: levelRaw as Level } : {}),
    ...(q ? { q } : {}),
    ...(before !== undefined ? { before } : {}),
    ...(after !== undefined ? { after } : {}),
    ...(limit !== undefined ? { limit } : {}),
  });
  return json(result);
}
