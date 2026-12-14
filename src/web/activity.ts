/**
 * Activity's HTTP API: the run timeline and its pinned lists, one run's detail, and the owner's actions
 * (stop, answer an approval, undo a write, dismiss skipped steps). Every route is served by WebServer's
 * `/api/` branch, so it carries the same login and Host/Origin checks as the rest of the WebUI.
 */
import type { ApprovalChoice } from "../approval/view.ts";
import type { PendingApproval } from "../approval/service.ts";
import { readRunToolCalls } from "../gateway/history.ts";
import type { ApprovalRecordStore } from "../store/approvals.ts";
import { ERROR_PIN_DAYS, RUN_KINDS, SKIPPED_PIN_DAYS, type RunKind } from "../store/runs.ts";
import type { RunStore } from "../store/runs.ts";
import type { UndoStore } from "../undo/store.ts";
import { undoCommand } from "../undo/command.ts";
import { decodeParam, json, type WebRequestContext } from "./server.ts";

const CHOICES = new Set<ApprovalChoice>(["once", "session", "always", "deny"]);
const DAY_MS = 24 * 60 * 60_000;

export interface ActivityDeps {
  runs: RunStore;
  approvals: ApprovalRecordStore;
  undo?: UndoStore;
  pendingAll(): PendingApproval[];
  answerById(id: string, choice: ApprovalChoice): Promise<boolean>;
  /** Stops the live run whose current run id is `runId`; undefined when nothing is running it. */
  stopRun(runId: string): Promise<string | undefined>;
  /** The stored session's JSONL file, for the run detail's tool calls. */
  sessionFile(sessionId: string): string | undefined;
  now?: () => number;
  onPinnedChanged?: () => void;
}

const isRunKind = (v: string): v is RunKind => (RUN_KINDS as readonly string[]).includes(v);

function parseNonNegInt(raw: string | null): number | undefined | "invalid" {
  if (raw === null || raw === "") return undefined;
  if (!/^\d+$/.test(raw)) return "invalid";
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : "invalid";
}

async function bodyOf(req: Request): Promise<{ ok: true; body: Record<string, unknown> } | { ok: false; res: Response }> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return { ok: false, res: json({ error: "Invalid JSON" }, 400) };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, res: json({ error: "Expected a JSON object" }, 400) };
  }
  return { ok: true, body: raw as Record<string, unknown> };
}

export async function handleActivityApi(ctx: WebRequestContext, deps: ActivityDeps): Promise<Response | undefined> {
  const { req, url } = ctx;
  const path = url.pathname;
  if (path !== "/api/activity" && !path.startsWith("/api/activity/")) return undefined;
  const now = deps.now ?? Date.now;

  if (path === "/api/activity") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const kindText = url.searchParams.getAll("kind").flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
    const kinds = [...new Set(kindText)];
    const bad = kinds.find((k) => !isRunKind(k));
    if (bad !== undefined) return json({ error: `Invalid kind: ${bad}` }, 400);
    const before = parseNonNegInt(url.searchParams.get("before"));
    if (before === "invalid") return json({ error: "Invalid before" }, 400);
    const limit = parseNonNegInt(url.searchParams.get("limit"));
    if (limit === "invalid" || limit === 0) return json({ error: "Invalid limit" }, 400);
    const place = url.searchParams.get("place") || undefined;
    const entry = url.searchParams.get("entry") || undefined;
    const rows = deps.runs.list({
      ...(kinds.length > 0 ? { kinds: kinds as RunKind[] } : {}),
      ...(place !== undefined ? { place } : {}),
      ...(entry !== undefined ? { entryId: entry } : {}),
      ...(before !== undefined ? { before } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const counts = deps.approvals.countsByRun(rows.map((r) => r.id));
    return json({ runs: rows.map((r) => ({ ...r, approvals: counts.get(r.id) ?? 0 })) });
  }

  if (path === "/api/activity/pinned") {
    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const t = now();
    return json({
      running: deps.runs.running(),
      waiting: {
        approvals: deps.pendingAll(),
        skipped: deps.runs.recentlySkipped(t - SKIPPED_PIN_DAYS * DAY_MS),
      },
      errors: deps.runs.recentErrors(t - ERROR_PIN_DAYS * DAY_MS),
    });
  }

  if (path === "/api/activity/errors/dismiss-all") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const parsed = await bodyOf(req);
    if (!parsed.ok) return parsed.res;
    // The page sends the errors it shows; one that arrived after it was drawn is not dismissed unseen.
    const ids = parsed.body.ids;
    if (!Array.isArray(ids) || ids.length > 200 || !ids.every((id) => typeof id === "string")) {
      return json({ error: "ids must be an array of at most 200 run ids" }, 400);
    }
    const dismissed = deps.runs.dismissErrors(ids as string[]);
    deps.onPinnedChanged?.();
    return json({ ok: true, dismissed });
  }

  const approvalMatch = /^\/api\/activity\/approvals\/([^/]+)$/.exec(path);
  if (approvalMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const id = decodeParam(approvalMatch[1]!);
    if (id === undefined) return json({ error: "Invalid approval id" }, 400);
    const parsed = await bodyOf(req);
    if (!parsed.ok) return parsed.res;
    const choice = parsed.body.choice;
    if (typeof choice !== "string" || !CHOICES.has(choice as ApprovalChoice)) {
      return json({ error: "Invalid approval choice" }, 400);
    }
    const ok = await deps.answerById(id, choice as ApprovalChoice);
    return ok
      ? json({ ok: true })
      : json({ error: "No such pending approval, or this choice is not offered" }, 404);
  }

  const undoMatch = /^\/api\/activity\/undo\/([^/]+)$/.exec(path);
  if (undoMatch) {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!deps.undo) return json({ error: "Undo is not available." }, 404);
    const id = decodeParam(undoMatch[1]!);
    if (id === undefined) return json({ error: "Invalid undo id" }, 400);
    const parsed = await bodyOf(req);
    if (!parsed.ok) return parsed.res;
    const force = parsed.body.force;
    if (force !== undefined && typeof force !== "boolean") return json({ error: "force must be a boolean" }, 400);
    const text = undoCommand({
      store: deps.undo,
      args: `${id}${force === true ? " force" : ""}`,
      titleOf: () => undefined,
    });
    const ok = text.startsWith("↩️ ") && !text.startsWith("↩️ Not reverted");
    return json({ ok, text });
  }

  const runMatch = /^\/api\/activity\/runs\/([^/]+?)(?:\/(stop|dismiss-skipped|dismiss-error))?$/.exec(path);
  if (!runMatch) return undefined;
  const id = decodeParam(runMatch[1]!);
  if (id === undefined) return json({ error: "Invalid run id" }, 400);
  const action = runMatch[2];

  if (action === "stop") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    const text = await deps.stopRun(id);
    if (text === undefined) return json({ error: "No running run with this id." }, 404);
    return json({ ok: true, text });
  }

  if (action === "dismiss-skipped") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    return deps.runs.dismissSkipped(id)
      ? json({ ok: true })
      : json({ error: "Run not found" }, 404);
  }

  if (action === "dismiss-error") {
    if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
    if (!deps.runs.dismissError(id)) return json({ error: "Run not found" }, 404);
    deps.onPinnedChanged?.();
    return json({ ok: true });
  }

  if (action !== undefined) return json({ error: "Not found" }, 404);
  if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
  const run = deps.runs.summary(id);
  if (!run) return json({ error: "Run not found" }, 404);
  const file = run.sessionId ? deps.sessionFile(run.sessionId) : undefined;
  const tools = file
    ? await readRunToolCalls(file, run.startedAt, run.endedAt ?? now())
    : [];
  const undo = (deps.undo?.list() ?? [])
    .filter((r) => r.runId === id)
    .map((r) => {
      const check = deps.undo!.canRevert(r.id);
      return { ...r, revertable: check.ok, ...(check.ok ? {} : { why: check.why }) };
    });
  return json({
    run,
    approvals: deps.approvals.listByRun(id),
    undo,
    tools,
    sessionId: run.sessionId,
    canStop: run.status === "running" && run.sessionId !== null,
  });
}
