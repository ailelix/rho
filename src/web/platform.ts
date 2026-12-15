import { randomUUID } from "node:crypto";
import { mkdir, realpath, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { ServerWebSocket } from "bun";
import type { ApprovalHandle, ApprovalView } from "../approval/view.ts";
import type { CommandRegistry } from "../gateway/commands.ts";
import type { MediaStore } from "../store/media.ts";
import type { RunRecord } from "../store/runs.ts";
import {
  placeId,
  type Gateway,
  type Outgoing,
  type Place,
  type Platform,
} from "../gateway/platform.ts";
import { log } from "../log.ts";
import { inboxName } from "../platforms/shared/inbox.ts";
import { sendFileTool } from "../platforms/shared/send-file.ts";
import {
  parseWebClientFrame,
  stringifyWebFrame,
  type WebApprovalRequest,
  type WebAttachedFile,
  type WebSecretRequest,
  type WebServerFrame,
  type WebSessionItem,
} from "./protocol.ts";
import { decodeParam, json, type WebRequestContext, type WebSocketData } from "./server.ts";

export const WEB_PLACE: Place = { platform: "web", key: "web", title: "web" };
export const WEB_PLACE_ID = placeId(WEB_PLACE);

const IMAGE_UPLOAD_LIMIT = 20 * 1024 * 1024;
const FILE_UPLOAD_LIMIT = 50 * 1024 * 1024;
const MAX_ACTIVE_DETAILS = 60;
const MAX_DOWNLOAD_TOKENS = 200;
const RUN_COMMANDS = new Set(["steer", "queue", "skill"]);
const isHistorySwitchCommand = (name: string | undefined, args: string): boolean =>
  name === "new" || (name === "session" && /^load(?:\s|$)/i.test(args.trim()));

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ogg": "audio/ogg",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".zip": "application/zip",
};

function mimeForPath(filePath: string): string {
  return MIME_BY_EXT[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

/** Raster images may render inline; SVG stays a download because it can run script on rho's origin. */
const INLINE_IMAGE_MIMES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/gif": true,
  "image/webp": true,
  "image/avif": true,
};

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Checks that target resolves strictly within root (after resolving symlinks when available). */
async function isInsideDir(targetPath: string, rootDir: string): Promise<string | undefined> {
  try {
    const realRoot = await realpath(rootDir);
    const realTarget = await realpath(targetPath);
    const rel = relative(realRoot, realTarget);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return realTarget;
  } catch {
    return undefined;
  }
}

interface DownloadEntry {
  path: string;
  name: string;
  size: number;
  mimeType: string;
}

interface PendingSecret {
  request: WebSecretRequest;
  resolve: (value: string | undefined) => void;
  cleanup: () => void;
}

export interface WebPlatformOptions {
  workspace: string;
  inbox: string;
  commands: CommandRegistry;
  listSessions?: (placeKey: string) => WebSessionItem[];
  cleanupProgress?: boolean | (() => boolean);
  secretTimeoutMs?: number | (() => number);
  /** Cache for the owner's image attachments; without it the live frame only carries the count. */
  media?: MediaStore;
}

/**
 * Serves the `web:web` place over WebSocket + REST upload/download/session endpoints.
 * All open browser tabs mirror the single `web:web` session in real time.
 */
export class WebPlatform implements Platform {
  readonly name = "web";
  private gateway: Gateway | null = null;
  private readonly clients = new Set<ServerWebSocket<WebSocketData>>();
  /** Sockets waiting for their welcome (history is read asynchronously), each with the broadcasts held for after it. */
  private readonly welcoming = new Map<ServerWebSocket<WebSocketData>, string[]>();
  private readonly pendingApprovals = new Map<string, WebApprovalRequest>();
  private readonly pendingSecrets = new Map<string, PendingSecret>();
  private readonly downloads = new Map<string, DownloadEntry>();

  private activeProgress: string | undefined;
  private activeDetails: string[] = [];

  constructor(private readonly o: WebPlatformOptions) {}

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
  }

  async stop(): Promise<void> {
    for (const [, pending] of this.pendingSecrets) {
      pending.cleanup();
      pending.resolve(undefined);
    }
    this.pendingSecrets.clear();
    this.pendingApprovals.clear();
    for (const ws of this.clients) {
      try {
        ws.close(1001, "Server stopping");
      } catch {
        // ignore close errors
      }
    }
    this.clients.clear();
  }

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(this.o.workspace, out)];
  }

  async post(place: string, text: string): Promise<string[]> {
    if (place !== WEB_PLACE_ID) return [];
    this.broadcast({ type: "cron_post", text });
    return [randomUUID()];
  }

  outgoing(place: string): Outgoing | undefined {
    if (place !== WEB_PLACE_ID) return undefined;
    return {
      reply: async (text) => {
        if (text.startsWith("💬 btw")) {
          this.broadcast({ type: "btw", text: text.replace(/^💬 btw\s*/, "") });
          return;
        }
        this.broadcast({ type: "reply", text });
      },
      notice: async (text) => {
        this.broadcast({ type: "notice", text });
      },
      typing: async () => {
        this.broadcast({ type: "typing" });
      },
      progress: async (line) => {
        this.activeProgress = line;
        this.broadcast({ type: "progress", line });
      },
      detail: async (line) => {
        this.activeDetails.push(line);
        if (this.activeDetails.length > MAX_ACTIVE_DETAILS) {
          this.activeDetails.shift();
        }
        this.broadcast({ type: "detail", line });
      },
      finishProgress: async (ok) => {
        this.activeProgress = undefined;
        this.activeDetails = [];
        this.broadcast({ type: "finish_progress", ok });
        this.broadcastStatusAndSessions();
      },
      ack: async (kind) => {
        this.broadcast({ type: "ack", kind });
      },
      attach: async (filePath, caption) => {
        const file = await this.registerDownload(filePath, caption);
        if (!file) {
          log.warn(`refusing to share non-workspace or missing file: ${filePath}`, "web");
          return;
        }
        this.broadcast({ type: "attach", file });
      },
      approval: async (view) => this.openApproval(view),
      secret: (name, signal) => this.askSecret(name, signal),
      showsHistory: true,
      // The router pushes this whenever the attached session's title, model, context or running state may have
      // changed; the sidebar's list shows the same facts, so it is sent along.
      status: (view) => {
        this.broadcast({ type: "status", status: view });
        this.broadcast({ type: "sessions", sessions: this.sessionsSnapshot() });
      },
    };
  }

  private async registerDownload(filePath: string, caption?: string): Promise<WebAttachedFile | undefined> {
    const abs = resolve(this.o.workspace, filePath);
    const safePath = await isInsideDir(abs, this.o.workspace);
    if (!safePath) return undefined;
    const st = await stat(safePath).catch(() => undefined);
    if (!st || !st.isFile()) return undefined;
    const token = randomUUID();
    const name = basename(safePath);
    const mimeType = mimeForPath(safePath);
    this.downloads.set(token, { path: safePath, name, size: st.size, mimeType });
    while (this.downloads.size > MAX_DOWNLOAD_TOKENS) {
      const oldest = this.downloads.keys().next().value;
      if (!oldest) break;
      this.downloads.delete(oldest);
    }
    return {
      token,
      name,
      size: st.size,
      mimeType,
      ...(caption ? { caption } : {}),
      url: `/api/files/${token}`,
    };
  }

  private openApproval(view: ApprovalView): ApprovalHandle {
    const request: WebApprovalRequest = {
      id: view.id,
      tool: view.tool,
      detail: view.detail,
      reasons: view.reasons,
      alwaysRules: view.alwaysRules,
      choices: view.choices,
      ...(view.fullDetail !== undefined ? { fullDetail: view.fullDetail } : {}),
      ...(view.escalated !== undefined ? { escalated: view.escalated } : {}),
      ...(view.session !== undefined ? { session: view.session } : {}),
      ...(view.attached !== undefined ? { attached: view.attached } : {}),
    };
    this.pendingApprovals.set(view.id, request);
    this.broadcast({ type: "approval_request", request });
    return {
      settle: async (outcome: string) => {
        this.pendingApprovals.delete(view.id);
        this.broadcast({ type: "approval_settled", id: view.id, outcome });
      },
    };
  }

  private askSecret(name: string, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return Promise.resolve(undefined);
    const id = randomUUID();
    const request: WebSecretRequest = { id, name };
    return new Promise((resolvePromise) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.pendingSecrets.delete(id);
      };
      const finish = (value: string | undefined) => {
        if (!this.pendingSecrets.has(id)) return;
        cleanup();
        this.broadcast({ type: "secret_settled", id, submitted: value !== undefined });
        resolvePromise(value);
      };
      const onAbort = () => finish(undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      const timeoutMs = typeof this.o.secretTimeoutMs === "function" ? this.o.secretTimeoutMs() : this.o.secretTimeoutMs;
      if (timeoutMs && timeoutMs > 0) {
        timer = setTimeout(() => finish(undefined), timeoutMs);
        timer.unref?.();
      }
      this.pendingSecrets.set(id, { request, resolve: finish, cleanup });
      this.broadcast({ type: "secret_request", request });
    });
  }

  /** Activity's live frames; only authenticated sockets are in `clients`, so no other client sees them. */
  broadcastActivityRun(run: RunRecord): void {
    this.broadcast({ type: "activity_run", run });
  }

  broadcastActivityPinned(): void {
    this.broadcast({ type: "activity_pinned" });
  }

  /** Command output keeps its line structure; a `/btw` answer still gets its own ephemeral frame. */
  private broadcastCommandReply(text: string): void {
    if (text.startsWith("💬 btw")) {
      this.broadcast({ type: "btw", text: text.replace(/^💬 btw\s*/, "") });
      return;
    }
    this.broadcast({ type: "reply", text, command: true });
  }

  private broadcast(frame: WebServerFrame): void {
    const wire = stringifyWebFrame(frame);
    for (const ws of this.clients) {
      const held = this.welcoming.get(ws);
      if (held) {
        held.push(wire);
        continue;
      }
      try {
        ws.send(wire);
      } catch {
        this.clients.delete(ws);
      }
    }
  }

  private send(ws: ServerWebSocket<WebSocketData>, frame: WebServerFrame): void {
    try {
      ws.send(stringifyWebFrame(frame));
    } catch {
      this.clients.delete(ws);
    }
  }

  private sessionsSnapshot(): WebSessionItem[] {
    return this.o.listSessions?.(WEB_PLACE_ID) ?? [];
  }

  private broadcastStatusAndSessions(): void {
    if (!this.gateway) return;
    this.broadcast({ type: "status", status: this.gateway.status(WEB_PLACE_ID) });
    this.broadcast({ type: "sessions", sessions: this.sessionsSnapshot() });
  }

  /**
   * The welcome is a snapshot; broadcasts made while it is being built are held and sent after it, so a reply or
   * notice that lands during the history read is not lost (and state frames still arrive newer than the snapshot).
   */
  private async sendWelcome(ws: ServerWebSocket<WebSocketData>): Promise<void> {
    if (!this.welcoming.has(ws)) this.welcoming.set(ws, []);
    try {
      if (!this.gateway) return;
      const history = (await this.gateway.history?.(WEB_PLACE_ID)) ?? [];
      if (!this.clients.has(ws)) return;
      this.send(ws, {
        type: "welcome",
        status: this.gateway.status(WEB_PLACE_ID),
        history,
        sessions: this.sessionsSnapshot(),
        commands: this.gateway.commandList(),
        ...(this.activeProgress !== undefined ? { activeProgress: this.activeProgress } : {}),
        activeDetails: [...this.activeDetails],
        pendingApprovals: [...this.pendingApprovals.values()],
        pendingSecrets: [...this.pendingSecrets.values()].map((p) => p.request),
      });
    } finally {
      const held = this.welcoming.get(ws) ?? [];
      this.welcoming.delete(ws);
      if (this.clients.has(ws)) {
        for (const wire of held) {
          try {
            ws.send(wire);
          } catch {
            this.clients.delete(ws);
            break;
          }
        }
      }
    }
  }

  readonly wsHandlers = {
    open: (ws: ServerWebSocket<WebSocketData>) => {
      this.clients.add(ws);
      void this.sendWelcome(ws);
    },
    close: (ws: ServerWebSocket<WebSocketData>) => {
      this.clients.delete(ws);
      this.welcoming.delete(ws);
    },
    message: (ws: ServerWebSocket<WebSocketData>, raw: string | Buffer) => {
      const str = typeof raw === "string" ? raw : raw.toString("utf8");
      const parsed = parseWebClientFrame(str);
      if (!parsed.ok) {
        this.send(ws, { type: "error", message: parsed.error });
        return;
      }
      this.handleFrame(ws, parsed.frame).catch((e) => {
        log.error(`web ws handler failed: ${errMsg(e)}`, "web");
        this.send(ws, { type: "error", message: errMsg(e) });
      });
    },
  };

  private async handleFrame(ws: ServerWebSocket<WebSocketData>, frame: ReturnType<typeof parseWebClientFrame> extends infer R ? R extends { ok: true; frame: infer F } ? F : never : never): Promise<void> {
    if (!this.gateway) {
      this.send(ws, { type: "error", message: "Gateway not ready" });
      return;
    }

    switch (frame.type) {
      case "hello":
        await this.sendWelcome(ws);
        return;

      case "sessions":
        this.send(ws, { type: "sessions", sessions: this.sessionsSnapshot() });
        return;

      case "complete":
        this.send(ws, {
          type: "completions",
          items: this.gateway.complete(frame.text),
          ...(frame.seq !== undefined ? { seq: frame.seq } : {}),
        });
        return;

      case "approve": {
        if (!this.pendingApprovals.has(frame.id)) return;
        this.gateway.answerApproval(frame.id, frame.choice);
        return;
      }

      case "secret": {
        const pending = this.pendingSecrets.get(frame.id);
        if (!pending) return;
        const val = frame.value === undefined || frame.value === "" ? undefined : frame.value;
        pending.resolve(val);
        return;
      }

      case "session_new":
        await this.dispatchMessage("/new");
        return;

      case "session_load":
        await this.dispatchMessage(`/session load ${frame.target}`);
        return;

      case "message":
        await this.dispatchMessage(frame.text, frame.images);
        return;
    }
  }

  async dispatchMessage(text: string, images?: ImageContent[]): Promise<void> {
    if (!this.gateway) return;
    const baseOut = this.outgoing(WEB_PLACE_ID)!;
    const matched = this.o.commands.match(text);
    const cmdName = matched?.command.name;
    // A slash command's output is plain text with meaningful line breaks (tables, lists), unlike a model reply,
    // which is markdown: mark it so the WebUI keeps its lines instead of collapsing them into one paragraph.
    const commandReply = Boolean(matched) && !(cmdName && RUN_COMMANDS.has(cmdName));
    let cmdProgress = false;
    const out: Outgoing = {
      ...baseOut,
      reply: async (text) => {
        if (!commandReply) return baseOut.reply(text);
        this.broadcastCommandReply(text);
      },
      progress: async (line) => { cmdProgress = true; await baseOut.progress(line); },
      detail: async (line) => { cmdProgress = true; await baseOut.detail?.(line); },
    };

    if (!cmdName || RUN_COMMANDS.has(cmdName)) {
      const imageUrls = images?.length ? await this.cacheImages(images) : [];
      this.broadcast({
        type: "user_message",
        text,
        ...(images?.length ? { imageCount: images.length } : {}),
        ...(imageUrls.length ? { images: imageUrls } : {}),
      });
    }

    // A slow command (an /install, a /btw that has to open the agent first) says so at once; its result follows.
    const started = commandReply ? matched!.command.started?.(matched!.args) : undefined;
    if (started) this.broadcast({ type: "notice", text: started });

    try {
      await this.gateway.message(WEB_PLACE, out, text, images?.length ? images : undefined);
    } catch (e) {
      // A failure here never goes unanswered: the alert is shown even when the router could not reply.
      log.error(`web dispatch failed: ${errMsg(e)}`, "web");
      this.broadcast({ type: "error", message: errMsg(e) });
    } finally {
      if (cmdName && !RUN_COMMANDS.has(cmdName)) {
        if (cmdProgress || !this.gateway.status(WEB_PLACE_ID).running) {
          await baseOut.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "web"));
        }
        if (isHistorySwitchCommand(cmdName, matched?.args ?? "")) {
          const history = (await this.gateway.history?.(WEB_PLACE_ID)) ?? [];
          this.broadcast({ type: "history", history });
        }
        this.broadcastStatusAndSessions();
      }
    }
  }

  /** Stores the owner's images so the live frame can point at them; a failed write only costs the thumbnail. */
  private async cacheImages(images: ImageContent[]): Promise<string[]> {
    const media = this.o.media;
    if (!media) return [];
    const urls = await Promise.all(images.map((img) =>
      media.putImageBase64(img.data, img.mimeType).catch((e) => {
        log.warn(`could not cache an image: ${errMsg(e)}`, "web");
        return undefined;
      })));
    return urls.filter((u): u is string => Boolean(u));
  }

  /** Handles HTTP API endpoints owned by web chat (`/api/sessions*`, `/api/chat/upload`, `/api/files/:token`). */
  async handleApi(ctx: WebRequestContext): Promise<Response | undefined> {
    const { req, url } = ctx;

    if (url.pathname === "/api/sessions" && req.method === "GET") {
      return json({
        sessions: this.sessionsSnapshot(),
        status: this.gateway?.status(WEB_PLACE_ID) ?? null,
      });
    }

    if (url.pathname === "/api/sessions/load" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { target?: unknown } | null;
      if (!body || typeof body.target !== "string" || !body.target.trim()) {
        return json({ error: "target is required" }, 400);
      }
      await this.dispatchMessage(`/session load ${body.target.trim()}`);
      return json({ ok: true, status: this.gateway?.status(WEB_PLACE_ID) ?? null, sessions: this.sessionsSnapshot() });
    }

    if (url.pathname === "/api/sessions/new" && req.method === "POST") {
      await this.dispatchMessage("/new");
      return json({ ok: true, status: this.gateway?.status(WEB_PLACE_ID) ?? null, sessions: this.sessionsSnapshot() });
    }

    if (url.pathname === "/api/chat/upload" && req.method === "POST") {
      const form = await req.formData().catch(() => null);
      if (!form) return json({ error: "Expected multipart/form-data" }, 400);
      const entries = form.getAll("file").filter((v): v is File => v instanceof File);
      if (!entries.length) return json({ error: "No file uploaded" }, 400);

      const items: unknown[] = [];
      for (const file of entries) {
        if (file.size > FILE_UPLOAD_LIMIT) {
          return json({ error: `${file.name} exceeds ${FILE_UPLOAD_LIMIT} byte upload limit` }, 413);
        }
        const bytes = Buffer.from(await file.arrayBuffer());
        const isImage = file.type.startsWith("image/") && bytes.length <= IMAGE_UPLOAD_LIMIT;
        if (isImage) {
          items.push({
            kind: "image",
            name: file.name,
            mimeType: file.type,
            size: bytes.length,
            data: bytes.toString("base64"),
          });
        } else {
          await mkdir(this.o.inbox, { recursive: true });
          const dest = join(this.o.inbox, inboxName(new Date(), file.name || "upload.bin"));
          await writeFile(dest, bytes);
          items.push({
            kind: "file",
            name: file.name || basename(dest),
            mimeType: file.type || "application/octet-stream",
            size: bytes.length,
            path: dest,
          });
        }
      }
      return json({ items });
    }

    if (url.pathname.startsWith("/api/files/") && (req.method === "GET" || req.method === "HEAD")) {
      const token = decodeParam(url.pathname.slice("/api/files/".length));
      if (token === undefined) return json({ error: "Invalid file token" }, 400);
      const entry = this.downloads.get(token);
      if (!entry) return json({ error: "File not found" }, 404);
      const safe = await isInsideDir(entry.path, this.o.workspace);
      if (!safe) return json({ error: "Forbidden" }, 403);
      let st;
      try {
        st = await stat(safe);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return json({ error: "File not found" }, 404);
        throw e;
      }
      if (!st.isFile()) return json({ error: "File not found" }, 404);
      // Raster images display inline (a send_file attachment is shown as a thumbnail); everything else downloads.
      const disposition = INLINE_IMAGE_MIMES[entry.mimeType] ? "inline" : "attachment";
      return new Response(Bun.file(safe), {
        headers: {
          "Content-Type": entry.mimeType,
          "Content-Disposition": `${disposition}; filename="${entry.name.replace(/"/g, "")}"`,
          "Content-Length": String(st.size),
        },
      });
    }

    return undefined;
  }
}
