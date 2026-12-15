import { readFile } from "node:fs/promises";
import { basename, dirname, extname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RhoConfig } from "../../config/load.ts";
import type { MatrixConfig } from "../../config/platforms.ts";
import type { CommandRegistry } from "../../gateway/commands.ts";
import { placeId, type Gateway, type Outgoing, type Place, type Platform } from "../../gateway/platform.ts";
import { log } from "../../log.ts";
import { FULL_DETAIL_MAX_MESSAGES, fullDetailMessages } from "../shared/approval-text.ts";
import { ingestAttachments, type IncomingAttachment, type TranscribeAudio } from "../shared/attachments.ts";
import { formatModelList } from "../shared/model-list.ts";
import { headerFor, ProgressHub, ProgressMessage } from "../shared/progress.ts";
import { sendFileTool } from "../shared/send-file.ts";
import { planReply } from "../shared/split.ts";
import { MatrixApiError, MatrixClient, type MatrixEvent, type MatrixSyncResponse } from "./api.ts";
import { choiceForReaction, matrixApprovalText, offeredReactions } from "./approval.ts";
import { markdownToMatrixHtml } from "./format.ts";
import {
  cleanMatrixText,
  parsePlaceId,
  placeKey,
  placeTitle,
  replyToEventIdOf,
  shouldHandleMessage,
  threadRootOf,
  type MatrixTarget,
} from "./listen.ts";
import { readMatrixState, writeMatrixState, type MatrixState } from "./state.ts";

const MATRIX_TEXT_LIMIT = 16_000;
const MATRIX_IMAGE_LIMIT = 20 * 1024 * 1024;
const TYPING_TIMEOUT_MS = 10_000;
const TYPING_REFRESH_MS = 8_000;
const STOP_DRAIN_TIMEOUT_MS = 3000;
const RUN_COMMANDS = new Set(["steer", "queue"]);
const ENCRYPTED_NOTICE =
  "🔒 This room is end-to-end encrypted, and rho cannot read encrypted rooms yet. Create a room without encryption and invite rho.";

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ogg": "audio/ogg",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json",
  ".pdf": "application/pdf",
};

const SYNC_FILTER = {
  account_data: { types: ["m.direct"] },
  room: {
    state: { types: ["m.room.name", "m.room.encryption", "m.room.member"] },
    timeline: { types: ["m.room.message", "m.reaction", "m.room.encrypted", "m.room.encryption", "m.room.name", "m.room.member"] },
  },
};

const INITIAL_SYNC_FILTER = {
  account_data: { types: ["m.direct"] },
  room: {
    state: { types: ["m.room.name", "m.room.encryption", "m.room.member"] },
    timeline: { limit: 0 },
  },
};

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface MatrixPlatformOptions {
  fetch?: typeof fetch;
  syncTimeoutMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  typingRefreshMs?: number;
  stopDrainTimeoutMs?: number;
  transcribe?: TranscribeAudio;
}

interface PendingReactionApproval {
  approvalId: string;
  roomId: string;
  reactionEventIds: string[];
}

export class MatrixPlatform implements Platform {
  readonly name = "matrix";
  private readonly client: MatrixClient;
  private gateway: Gateway | null = null;
  private state: MatrixState = {};
  private botUserId = "";
  private botDisplayName: string | undefined;
  private stopped = false;
  private syncAbort: AbortController | null = null;
  private syncLoop: Promise<void> | null = null;
  private readonly inFlight = new Set<Promise<void>>();
  private txnSeq = 0;

  private readonly listedRooms = new Set<string>();
  private resolvedHomeRoomId: string | undefined;
  private readonly joinedRooms = new Set<string>();
  private readonly directRooms = new Set<string>();
  private readonly roomNames = new Map<string, string>();
  private readonly roomMembers = new Map<string, Set<string>>();
  private readonly encryptedRooms = new Set<string>();
  private readonly encryptedNoticed = new Set<string>();
  private readonly lastThreadEvent = new Map<string, string>();
  private readonly pendingApprovals = new Map<string, PendingReactionApproval>();
  private readonly typingTimers = new Set<{ timer: ReturnType<typeof setInterval>; roomId: string }>();

  private readonly syncTimeoutMs: number;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly typingRefreshMs: number;
  private readonly stopDrainTimeoutMs: number;
  private readonly transcribe: TranscribeAudio | undefined;

  constructor(
    private readonly cfg: Omit<MatrixConfig, "enabled" | "accessToken"> & { accessToken: string },
    private readonly runs: RhoConfig["runs"],
    private readonly commands: CommandRegistry,
    private readonly inbox: string,
    private readonly dataDir: string,
    private readonly cron?: { byMessageId(id: string): { output: string } | undefined },
    options: MatrixPlatformOptions = {},
  ) {
    this.client = new MatrixClient({
      homeserver: cfg.homeserver,
      accessToken: cfg.accessToken,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.syncTimeoutMs = options.syncTimeoutMs ?? 30_000;
    this.backoffBaseMs = options.backoffBaseMs ?? 1000;
    this.backoffMaxMs = options.backoffMaxMs ?? 30_000;
    this.typingRefreshMs = options.typingRefreshMs ?? TYPING_REFRESH_MS;
    this.stopDrainTimeoutMs = options.stopDrainTimeoutMs ?? STOP_DRAIN_TIMEOUT_MS;
    this.transcribe = options.transcribe;
  }

  private nextTxnId(): string {
    return `rho-${Date.now()}-${++this.txnSeq}-${Math.random().toString(36).slice(2, 8)}`;
  }

  private saveState(): void {
    try {
      writeMatrixState(this.dataDir, this.state);
    } catch (e) {
      log.warn(`could not persist Matrix state: ${errMsg(e)}`, "matrix");
    }
  }

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
    this.stopped = false;
    this.syncAbort = new AbortController();
    this.state = readMatrixState(this.dataDir);
    this.joinedRooms.clear();
    this.directRooms.clear();
    this.roomNames.clear();
    this.roomMembers.clear();
    this.encryptedRooms.clear();
    this.encryptedNoticed.clear();
    this.lastThreadEvent.clear();

    const who = await this.client.whoami(this.syncAbort.signal);
    this.botUserId = who.user_id;
    let dirty = false;
    if (this.state.userId !== who.user_id) {
      this.state.userId = who.user_id;
      dirty = true;
    }
    if (who.device_id && !this.state.deviceId) {
      this.state.deviceId = who.device_id;
      dirty = true;
    }
    if (dirty) this.saveState();

    const profile = await this.client.getDisplayName(this.botUserId).catch(() => ({ displayname: undefined }));
    this.botDisplayName = profile.displayname;

    await this.resolveConfiguredRooms(this.syncAbort.signal);
    await this.loadDirectAccountData();

    // Always rebuild room metadata (names, encryption, members) on start; keep saved nextBatch for timeline.
    const initial = await this.client.sync({ timeout: 0, filter: INITIAL_SYNC_FILTER }, this.syncAbort.signal);
    this.ingestSyncMetadata(initial);
    if (!this.state.nextBatch) {
      this.state.nextBatch = initial.next_batch;
      this.saveState();
    }

    this.syncLoop = this.runSyncLoop();
    log.info(`connected as ${this.botUserId}`, "matrix");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.syncAbort?.abort();
    for (const entry of this.typingTimers) {
      clearInterval(entry.timer);
      if (this.botUserId) {
        void this.client.setTyping(entry.roomId, this.botUserId, false).catch(() => {});
      }
    }
    this.typingTimers.clear();
    if (this.syncLoop) {
      await this.syncLoop.catch(() => {});
      this.syncLoop = null;
    }
    await this.drainInFlight();
    this.syncAbort = null;
  }

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(dirname(this.inbox), out)];
  }

  async homePlace(): Promise<string | undefined> {
    const home = this.cfg.homeChannel;
    if (!home || !this.botUserId) return undefined;
    if (home !== "dm") {
      const roomId = this.resolvedHomeRoomId ?? (home.startsWith("!") ? home : undefined);
      if (!roomId) return undefined;
      return `matrix:${placeKey(roomId, this.isDmRoom(roomId))}`;
    }

    // 1. Reuse stored dmRoomId if still unencrypted and joined by exactly owner + bot.
    if (this.state.dmRoomId && !this.encryptedRooms.has(this.state.dmRoomId) && (await this.isValidDmRoom(this.state.dmRoomId))) {
      return `matrix:dm-${this.state.dmRoomId}`;
    }
    // 2. Find an existing DM in m.direct.
    for (const roomId of this.directRooms) {
      if (!this.encryptedRooms.has(roomId) && (await this.isValidDmRoom(roomId))) {
        this.state.dmRoomId = roomId;
        this.saveState();
        return `matrix:dm-${roomId}`;
      }
    }
    // 3. Create an unencrypted DM room and record it in m.direct and state.json.
    try {
      const created = await this.client.createRoom({
        is_direct: true,
        invite: [this.cfg.ownerId],
        preset: "trusted_private_chat",
      });
      const roomId = created.room_id;
      this.joinedRooms.add(roomId);
      this.directRooms.add(roomId);
      this.state.dmRoomId = roomId;
      this.saveState();
      await this.recordDirectRoom(roomId);
      return `matrix:dm-${roomId}`;
    } catch (e) {
      log.warn(`could not create Matrix DM room for home channel: ${errMsg(e)}`, "matrix");
      return undefined;
    }
  }

  async post(place: string, text: string): Promise<string[]> {
    const target = parsePlaceId(place);
    if (!target) {
      log.warn(`cannot post to ${place}: invalid matrix place`, "matrix");
      return [];
    }
    return this.sendReplyPlan(target, text);
  }

  outgoing(place: string): Outgoing | undefined {
    const target = parsePlaceId(place);
    if (!target) return undefined;
    return this.targetOutgoing(target);
  }

  private async resolveConfiguredRooms(signal?: AbortSignal): Promise<void> {
    this.listedRooms.clear();
    for (const r of this.cfg.rooms) {
      if (r.startsWith("!")) {
        this.listedRooms.add(r);
      } else if (r.startsWith("#")) {
        try {
          const res = await this.client.resolveRoomAlias(r, signal);
          this.listedRooms.add(res.room_id);
        } catch (e) {
          log.warn(`could not resolve Matrix room alias ${r}: ${errMsg(e)}`, "matrix");
        }
      }
    }
    if (this.cfg.homeChannel && this.cfg.homeChannel !== "dm") {
      if (this.cfg.homeChannel.startsWith("!")) {
        this.resolvedHomeRoomId = this.cfg.homeChannel;
      } else if (this.cfg.homeChannel.startsWith("#")) {
        try {
          const res = await this.client.resolveRoomAlias(this.cfg.homeChannel, signal);
          this.resolvedHomeRoomId = res.room_id;
        } catch (e) {
          log.warn(`could not resolve Matrix home_channel alias ${this.cfg.homeChannel}: ${errMsg(e)}`, "matrix");
        }
      }
    }
  }

  private async loadDirectAccountData(): Promise<void> {
    try {
      const data = await this.client.getAccountData<Record<string, unknown>>(this.botUserId, "m.direct");
      this.applyDirectMap(data);
    } catch {
      // 404 is normal when no m.direct account data exists yet.
    }
  }

  private applyDirectMap(content: Record<string, unknown>): void {
    const list = content[this.cfg.ownerId];
    if (!Array.isArray(list)) return;
    for (const id of list) {
      if (typeof id === "string" && id.startsWith("!")) this.directRooms.add(id);
    }
  }

  private async recordDirectRoom(roomId: string): Promise<void> {
    let existing: Record<string, unknown> = {};
    try {
      existing = await this.client.getAccountData<Record<string, unknown>>(this.botUserId, "m.direct");
    } catch {
      existing = {};
    }
    const prev = Array.isArray(existing[this.cfg.ownerId])
      ? (existing[this.cfg.ownerId] as unknown[]).filter((x): x is string => typeof x === "string")
      : [];
    const next = prev.includes(roomId) ? prev : [...prev, roomId];
    await this.client.setAccountData(this.botUserId, "m.direct", { ...existing, [this.cfg.ownerId]: next }).catch((e) => {
      log.debug(`updating m.direct failed: ${errMsg(e)}`, "matrix");
    });
  }

  private async isValidDmRoom(roomId: string): Promise<boolean> {
    try {
      const { joined } = await this.client.getJoinedMembers(roomId);
      const ids = Object.keys(joined);
      return ids.length === 2 && ids.includes(this.botUserId) && ids.includes(this.cfg.ownerId);
    } catch {
      return false;
    }
  }

  private isDmRoom(roomId: string): boolean {
    if (roomId === this.state.dmRoomId || this.directRooms.has(roomId)) return true;
    const members = this.roomMembers.get(roomId);
    if (members && members.size === 2 && members.has(this.botUserId) && members.has(this.cfg.ownerId)) return true;
    return false;
  }

  private ingestSyncMetadata(res: MatrixSyncResponse): void {
    for (const ev of res.account_data?.events ?? []) {
      if (ev.type === "m.direct") this.applyDirectMap(ev.content);
    }
    for (const [roomId, room] of Object.entries(res.rooms?.join ?? {})) {
      this.joinedRooms.add(roomId);
      for (const ev of room.state?.events ?? []) this.applyRoomStateEvent(roomId, ev);
      if (room.summary?.["m.joined_member_count"] === 2 && room.summary["m.heroes"]?.includes(this.cfg.ownerId)) {
        const set = this.roomMembers.get(roomId) ?? new Set<string>();
        set.add(this.botUserId);
        set.add(this.cfg.ownerId);
        this.roomMembers.set(roomId, set);
      }
    }
    for (const roomId of Object.keys(res.rooms?.leave ?? {})) {
      this.joinedRooms.delete(roomId);
    }
  }

  private applyRoomStateEvent(roomId: string, ev: MatrixEvent): void {
    if (ev.type === "m.room.name" && ev.state_key === "" && typeof ev.content.name === "string") {
      this.roomNames.set(roomId, ev.content.name);
    } else if (ev.type === "m.room.encryption" && ev.state_key === "") {
      this.encryptedRooms.add(roomId);
    } else if (ev.type === "m.room.member" && typeof ev.state_key === "string" && ev.state_key.length > 0) {
      const set = this.roomMembers.get(roomId) ?? new Set<string>();
      if (ev.content.membership === "join") set.add(ev.state_key);
      else set.delete(ev.state_key);
      this.roomMembers.set(roomId, set);
    }
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  private async drainInFlight(): Promise<void> {
    if (this.inFlight.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.stopDrainTimeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled([...this.inFlight]), timeout]);
    if (timer) clearTimeout(timer);
  }

  private async runSyncLoop(): Promise<void> {
    let attempt = 0;
    let outageLogged = false;

    while (!this.stopped) {
      try {
        const res = await this.client.sync(
          {
            ...(this.state.nextBatch ? { since: this.state.nextBatch } : {}),
            timeout: this.syncTimeoutMs,
            filter: SYNC_FILTER,
          },
          this.syncAbort?.signal,
        );
        if (outageLogged) {
          log.info("Matrix /sync recovered", "matrix");
          outageLogged = false;
        }
        attempt = 0;
        if (this.stopped) break;
        await this.dispatchSyncBatch(res, true);
        this.state.nextBatch = res.next_batch;
        this.saveState();
      } catch (e) {
        if (this.stopped || this.syncAbort?.signal.aborted) break;
        if (e instanceof MatrixApiError && e.errcode === "M_UNKNOWN_TOKEN") {
          log.error(`Matrix access token rejected (M_UNKNOWN_TOKEN): ${e.error}; stopping Matrix platform`, "matrix");
          this.stopped = true;
          break;
        }
        if (!outageLogged) {
          log.warn(`Matrix /sync error (will retry): ${errMsg(e)}`, "matrix");
          outageLogged = true;
        }
        const delay = e instanceof MatrixApiError && e.retryAfterMs !== undefined
          ? e.retryAfterMs
          : Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(attempt, 6));
        attempt++;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          const onAbort = () => { clearTimeout(timer); resolve(); };
          this.syncAbort?.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  }

  /** Exposed for tests to feed a `/sync` batch directly. */
  async processSyncBatch(res: MatrixSyncResponse): Promise<void> {
    await this.dispatchSyncBatch(res, false);
  }

  private async dispatchSyncBatch(res: MatrixSyncResponse, background: boolean): Promise<void> {
    this.ingestSyncMetadata(res);

    // Handle room invites: join only from owner, reject/leave all others.
    for (const [roomId, inv] of Object.entries(res.rooms?.invite ?? {})) {
      const inviteEv = inv.invite_state?.events?.find(
        (e) => e.type === "m.room.member" && e.state_key === this.botUserId && e.content.membership === "invite",
      );
      const inviter = inviteEv?.sender;
      if (inviter === this.cfg.ownerId) {
        const isDirect = Boolean(inviteEv?.content.is_direct);
        if (isDirect) this.directRooms.add(roomId);
        try {
          await this.client.joinRoom(roomId);
          this.joinedRooms.add(roomId);
          if (isDirect) await this.recordDirectRoom(roomId);
          log.info(`joined Matrix room ${roomId} on owner's invite`, "matrix");
        } catch (e) {
          log.warn(`failed to join Matrix room ${roomId}: ${errMsg(e)}`, "matrix");
        }
      } else {
        log.info(`rejecting Matrix invite to ${roomId} from non-owner ${inviter ?? "unknown"}`, "matrix");
        await this.client.leaveRoom(roomId).catch((e) => log.debug(`leaveRoom(${roomId}) failed: ${errMsg(e)}`, "matrix"));
      }
    }

    // Process joined room timelines.
    for (const [roomId, room] of Object.entries(res.rooms?.join ?? {})) {
      for (const ev of room.timeline?.events ?? []) {
        if (ev.state_key !== undefined && (ev.type === "m.room.name" || ev.type === "m.room.encryption" || ev.type === "m.room.member")) {
          this.applyRoomStateEvent(roomId, ev);
          continue;
        }
        if (ev.type === "m.room.encrypted") {
          if (ev.sender === this.cfg.ownerId) await this.notifyEncryptedOnce(roomId);
          continue;
        }
        if (ev.type === "m.reaction") {
          const p = this.onReaction(roomId, ev).catch((e) => log.error(`reaction handler failed: ${errMsg(e)}`, "matrix"));
          if (background) this.track(p);
          else await p;
          continue;
        }
        if (ev.type === "m.room.message") {
          if (this.encryptedRooms.has(roomId)) {
            if (ev.sender === this.cfg.ownerId) await this.notifyEncryptedOnce(roomId);
            continue;
          }
          const p = this.onMessage(roomId, ev).catch((e) => log.error(`message handler failed: ${errMsg(e)}`, "matrix"));
          if (background) this.track(p);
          else await p;
        }
      }
    }
  }

  private async notifyEncryptedOnce(roomId: string): Promise<void> {
    if (this.encryptedNoticed.has(roomId)) return;
    this.encryptedNoticed.add(roomId);
    log.warn(`Matrix room ${roomId} is encrypted; rho cannot read encrypted rooms yet`, "matrix");
    await this.client
      .sendEvent(roomId, "m.room.message", this.nextTxnId(), {
        msgtype: "m.notice",
        body: ENCRYPTED_NOTICE,
      })
      .catch((e) => log.debug(`could not post encrypted-room notice in ${roomId}: ${errMsg(e)}`, "matrix"));
  }

  private buildMessageContent(
    markdown: string,
    msgtype: "m.text" | "m.notice",
    target?: MatrixTarget,
  ): Record<string, unknown> {
    const content: Record<string, unknown> = { msgtype, body: markdown };
    try {
      const html = markdownToMatrixHtml(markdown);
      if (html) {
        content.format = "org.matrix.custom.html";
        content.formatted_body = html;
      }
    } catch {
      // Conversion failed: send plain body only.
    }
    if (target?.threadRootId) {
      const last = this.lastThreadEvent.get(`${target.roomId}/${target.threadRootId}`) ?? target.threadRootId;
      content["m.relates_to"] = {
        rel_type: "m.thread",
        event_id: target.threadRootId,
        is_falling_back: true,
        "m.in_reply_to": { event_id: last },
      };
    }
    return content;
  }

  private async sendMessage(
    target: MatrixTarget,
    markdown: string,
    msgtype: "m.text" | "m.notice" = "m.text",
  ): Promise<string> {
    const content = this.buildMessageContent(markdown, msgtype, target);
    const { event_id } = await this.client.sendEvent(target.roomId, "m.room.message", this.nextTxnId(), content);
    if (target.threadRootId) {
      this.lastThreadEvent.set(`${target.roomId}/${target.threadRootId}`, event_id);
    }
    return event_id;
  }

  private async editMessage(roomId: string, originalEventId: string, markdown: string): Promise<void> {
    const newContent = this.buildMessageContent(markdown, "m.text");
    const fallback: Record<string, unknown> = {
      msgtype: "m.text",
      body: `* ${markdown}`,
      "m.new_content": newContent,
      "m.relates_to": { rel_type: "m.replace", event_id: originalEventId },
    };
    if (typeof newContent.formatted_body === "string") {
      fallback.format = "org.matrix.custom.html";
      fallback.formatted_body = `* ${newContent.formatted_body}`;
    }
    await this.client.sendEvent(roomId, "m.room.message", this.nextTxnId(), fallback);
  }

  private async sendReplyPlan(target: MatrixTarget, text: string, msgtype: "m.text" | "m.notice" = "m.text"): Promise<string[]> {
    const plan = planReply(text, { limit: MATRIX_TEXT_LIMIT, maxMessages: 4 });
    const ids: string[] = [];
    for (const chunk of plan.messages) {
      ids.push(await this.sendMessage(target, chunk, msgtype));
    }
    if (plan.file) {
      const bytes = Buffer.from(plan.file.content, "utf8");
      const uploaded = await this.client.uploadMedia(bytes, plan.file.name, "text/markdown");
      const content: Record<string, unknown> = {
        msgtype: "m.file",
        body: plan.file.name,
        filename: plan.file.name,
        url: uploaded.content_uri,
        info: { mimetype: "text/markdown", size: bytes.length },
      };
      if (target.threadRootId) {
        const last = this.lastThreadEvent.get(`${target.roomId}/${target.threadRootId}`) ?? target.threadRootId;
        content["m.relates_to"] = {
          rel_type: "m.thread",
          event_id: target.threadRootId,
          is_falling_back: true,
          "m.in_reply_to": { event_id: last },
        };
      }
      const { event_id } = await this.client.sendEvent(target.roomId, "m.room.message", this.nextTxnId(), content);
      ids.push(event_id);
    }
    return ids;
  }

  private readonly progressHubsByTarget = new Map<string, ProgressHub>();

  private targetOutgoing(target: MatrixTarget, sourceEventId?: string): Outgoing {
    let typingEntry: { timer: ReturnType<typeof setInterval>; roomId: string } | undefined;
    const stopTyping = () => {
      if (!typingEntry) return;
      clearInterval(typingEntry.timer);
      this.typingTimers.delete(typingEntry);
      typingEntry = undefined;
      if (this.botUserId) {
        void this.client.setTyping(target.roomId, this.botUserId, false).catch(() => {});
      }
    };

    const key = `${target.roomId}/${target.threadRootId ?? ""}`;
    let hub = this.progressHubsByTarget.get(key);
    if (!hub) {
      hub = new ProgressHub();
      this.progressHubsByTarget.set(key, hub);
    }
    let progress: ProgressMessage | undefined;
    const startProgress = () => {
      const current = progress ?? new ProgressMessage(
        async (text) => {
          const eventId = await this.sendMessage(target, text, "m.text");
          return {
            edit: async (next) => {
              await this.editMessage(target.roomId, eventId, next);
            },
            delete: async () => {
              await this.client.redactEvent(target.roomId, eventId, this.nextTxnId()).catch(() => {});
            },
          };
        },
        { maxChars: 3000, lineChars: 120, editIntervalMs: 3000 },
      );
      progress = current;
      hub.start(current);
      return current;
    };

    return {
      reply: async (text) => {
        stopTyping();
        await this.sendReplyPlan(target, text, "m.text");
      },
      notice: async (text) => {
        await this.sendReplyPlan(target, text, "m.notice");
      },
      typing: async () => {
        if (!this.botUserId) return;
        await this.client.setTyping(target.roomId, this.botUserId, true, TYPING_TIMEOUT_MS).catch(() => {});
        if (!typingEntry && !this.stopped) {
          const timer = setInterval(() => {
            void this.client.setTyping(target.roomId, this.botUserId, true, TYPING_TIMEOUT_MS).catch(() => {});
          }, this.typingRefreshMs);
          timer.unref?.();
          typingEntry = { timer, roomId: target.roomId };
          this.typingTimers.add(typingEntry);
        }
      },
      progress: (line) => startProgress().update(line),
      detail: (line) => startProgress().detail(line),
      status: (view) => { hub.header(headerFor(view)); },
      finishProgress: async (ok) => {
        stopTyping();
        const current = progress;
        if (!current) return;
        try { await current.finish(ok, this.runs.cleanupProgress); }
        finally { hub.finish(current); }
      },
      ack: async (kind) => {
        if (!sourceEventId) return;
        const key = kind === "steered" ? "↪️" : "⏳";
        await this.client
          .sendEvent(target.roomId, "m.reaction", this.nextTxnId(), {
            "m.relates_to": { rel_type: "m.annotation", event_id: sourceEventId, key },
          })
          .catch((e) => log.debug(`Matrix ack reaction failed: ${errMsg(e)}`, "matrix"));
      },
      attach: async (filePath, caption) => {
        const bytes = await readFile(filePath);
        const filename = basename(filePath);
        const mime = MIME_BY_EXT[extname(filename).toLowerCase()] ?? "application/octet-stream";
        let contentUri: string;
        try {
          const up = await this.client.uploadMedia(bytes, filename, mime);
          contentUri = up.content_uri;
        } catch (e) {
          if (e instanceof MatrixApiError && e.errcode === "M_TOO_LARGE") {
            await this.sendMessage(target, `Could not upload ${filename}: file exceeds the Matrix homeserver's upload limit.`, "m.notice");
            return;
          }
          throw e;
        }
        const isImage = mime.startsWith("image/");
        const content: Record<string, unknown> = {
          msgtype: isImage ? "m.image" : "m.file",
          body: caption ? `${caption} (${filename})` : filename,
          filename,
          url: contentUri,
          info: { mimetype: mime, size: bytes.length },
        };
        if (target.threadRootId) {
          const last = this.lastThreadEvent.get(`${target.roomId}/${target.threadRootId}`) ?? target.threadRootId;
          content["m.relates_to"] = {
            rel_type: "m.thread",
            event_id: target.threadRootId,
            is_falling_back: true,
            "m.in_reply_to": { event_id: last },
          };
        }
        await this.client.sendEvent(target.roomId, "m.room.message", this.nextTxnId(), content);
      },
      approval: async (v) => {
        if (v.fullDetail !== undefined) {
          const chunks = fullDetailMessages(v.fullDetail, 12_000);
          if (chunks.length <= FULL_DETAIL_MAX_MESSAGES) {
            for (const c of chunks) await this.sendMessage(target, c, "m.text");
          } else {
            const bytes = Buffer.from(v.fullDetail, "utf8");
            const up = await this.client.uploadMedia(bytes, "install-list.txt", "text/plain");
            await this.client.sendEvent(target.roomId, "m.room.message", this.nextTxnId(), {
              msgtype: "m.file",
              body: "install-list.txt",
              filename: "install-list.txt",
              url: up.content_uri,
              info: { mimetype: "text/plain", size: bytes.length },
            });
          }
        }
        const promptEventId = await this.sendMessage(target, matrixApprovalText(v), "m.text");
        const pending: PendingReactionApproval = {
          approvalId: v.id,
          roomId: target.roomId,
          reactionEventIds: [],
        };
        this.pendingApprovals.set(promptEventId, pending);

        for (const key of offeredReactions(v)) {
          try {
            const r = await this.client.sendEvent(target.roomId, "m.reaction", this.nextTxnId(), {
              "m.relates_to": { rel_type: "m.annotation", event_id: promptEventId, key },
            });
            pending.reactionEventIds.push(r.event_id);
          } catch (e) {
            log.debug(`Matrix approval pre-react (${key}) failed: ${errMsg(e)}`, "matrix");
          }
        }

        return {
          settle: async (outcome) => {
            this.pendingApprovals.delete(promptEventId);
            await this.editMessage(target.roomId, promptEventId, matrixApprovalText(v, outcome)).catch((e) => {
              log.debug(`Matrix approval settle edit failed: ${errMsg(e)}`, "matrix");
            });
            for (const rid of pending.reactionEventIds) {
              await this.client.redactEvent(target.roomId, rid, this.nextTxnId()).catch((e) => {
                log.debug(`Matrix approval reaction redact failed: ${errMsg(e)}`, "matrix");
              });
            }
          },
        };
      },
      // No `secret` method: Matrix has no masked secret input (Q13).
    };
  }

  private async onReaction(roomId: string, ev: MatrixEvent): Promise<void> {
    if (!this.gateway) return;
    if (!ev.sender || ev.sender !== this.cfg.ownerId || ev.sender === this.botUserId) return;
    const rel = ev.content["m.relates_to"] as { rel_type?: string; event_id?: string; key?: string } | undefined;
    if (rel?.rel_type !== "m.annotation" || !rel.event_id || !rel.key) return;

    const pending = this.pendingApprovals.get(rel.event_id);
    if (!pending || pending.roomId !== roomId) return;
    const choice = choiceForReaction(rel.key);
    if (!choice) return;
    await this.gateway.answerApproval(pending.approvalId, choice);
  }

  private extractMedia(ev: MatrixEvent): IncomingAttachment[] {
    const msgtype = ev.content.msgtype;
    if (msgtype !== "m.image" && msgtype !== "m.file" && msgtype !== "m.audio" && msgtype !== "m.video") return [];
    const url = typeof ev.content.url === "string" ? ev.content.url : undefined;
    if (!url || !url.startsWith("mxc://")) return [];
    const info = (ev.content.info && typeof ev.content.info === "object" ? ev.content.info : {}) as {
      mimetype?: string;
      size?: number;
    };
    const name =
      (typeof ev.content.filename === "string" && ev.content.filename) ||
      (typeof ev.content.body === "string" && ev.content.body) ||
      `${msgtype.slice(2)}-${ev.event_id ?? "file"}`;
    const mimeType =
      info.mimetype ??
      (msgtype === "m.image" ? "image/png" : msgtype === "m.audio" ? "audio/ogg" : msgtype === "m.video" ? "video/mp4" : "application/octet-stream");
    const voiceFlag = ev.content["org.matrix.msc3245.voice"];
    const isVoice = msgtype === "m.audio" && Object.hasOwn(ev.content, "org.matrix.msc3245.voice") && voiceFlag !== undefined && voiceFlag !== null && voiceFlag !== false;
    return [{
      name,
      mimeType,
      ...(isVoice ? { voice: true } : {}),
      ...(typeof info.size === "number" ? { size: info.size } : {}),
      fetch: () => this.client.downloadMxc(url),
    }];
  }

  private async onMessage(roomId: string, ev: MatrixEvent): Promise<void> {
    if (!this.gateway) return;
    const isDm = this.isDmRoom(roomId);
    if (!shouldHandleMessage({
      ev,
      ownerId: this.cfg.ownerId,
      botUserId: this.botUserId,
      ...(this.botDisplayName ? { botDisplayName: this.botDisplayName } : {}),
      roomId,
      isDm,
      listedRooms: this.listedRooms,
    })) {
      return;
    }

    const msgtype = ev.content.msgtype;
    const isMedia = msgtype === "m.image" || msgtype === "m.file" || msgtype === "m.audio" || msgtype === "m.video";
    const rawBody = typeof ev.content.body === "string" ? ev.content.body : "";
    let text = isMedia ? "" : cleanMatrixText(rawBody);
    const typed = text;

    const { images, saved, lines } = await ingestAttachments(this.extractMedia(ev), {
      inbox: this.inbox,
      imageLimit: MATRIX_IMAGE_LIMIT,
      logScope: "matrix",
      ...(this.transcribe ? { transcribe: this.transcribe } : {}),
    });
    for (const line of lines) text = text ? `${text}\n${line}` : line;

    if (!typed && !images.length && !saved && !lines.length) {
      log.debug("ignored a Matrix message with nothing to act on", "matrix");
      return;
    }

    const threadRootId = threadRootOf(ev);
    if (threadRootId && ev.event_id) {
      this.lastThreadEvent.set(`${roomId}/${threadRootId}`, ev.event_id);
    }
    const key = placeKey(roomId, isDm, threadRootId);
    const title = placeTitle(isDm, this.roomNames.get(roomId), roomId, Boolean(threadRootId));
    const place: Place = { platform: "matrix", key, title };
    const target: MatrixTarget = { roomId, ...(threadRootId ? { threadRootId } : {}) };

    // Cron reply attribution.
    let quoted: string | undefined;
    const replyToId = replyToEventIdOf(ev);
    if (replyToId) {
      const trigger = this.cron?.byMessageId(replyToId);
      if (trigger?.output.trim()) quoted = trigger.output;
    }

    const out = this.targetOutgoing(target, ev.event_id);
    const matched = this.commands.match(text);
    const cmdName = matched?.command.name;
    if (cmdName === "model" && !matched!.args.trim() && !images.length && this.gateway.models) {
      const providers = (await this.gateway.models()) ?? [];
      const current = this.gateway.status(placeId(place)).model;
      await out.reply(formatModelList(providers, current, "!model"));
      return;
    }

    try {
      await this.gateway.message(place, out, text, images.length ? images : undefined, quoted);
    } finally {
      if (cmdName && !RUN_COMMANDS.has(cmdName)) {
        await out.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "matrix"));
      }
    }
  }
}
