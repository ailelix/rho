import { readFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RhoConfig } from "../../config/load.ts";
import type { SlackConfig } from "../../config/platforms.ts";
import type { CommandRegistry } from "../../gateway/commands.ts";
import { placeId, type Gateway, type Outgoing, type Place, type Platform } from "../../gateway/platform.ts";
import { log } from "../../log.ts";
import { FULL_DETAIL_MAX_MESSAGES, fullDetailMessages } from "../shared/approval-text.ts";
import { ingestAttachments, type IncomingAttachment } from "../shared/attachments.ts";
import { normalizeCommand } from "../shared/command-text.ts";
import { formatModelList } from "../shared/model-list.ts";
import { headerFor, ProgressHub, ProgressMessage } from "../shared/progress.ts";
import { sendFileTool } from "../shared/send-file.ts";
import { planReply } from "../shared/split.ts";
import { SlackApiError, SlackClient, type SlackMessageEvent, type SlackSocketEnvelope } from "./api.ts";
import { approvalBlocks, parseApprovalAction, settledApprovalText } from "./approval.ts";
import { isSlackFormatError, markdownToSlackMrkdwn } from "./format.ts";
import {
  cleanSlackText,
  EventDeduper,
  isDmChannel,
  parsePlaceId,
  placeKey,
  placeTitle,
  shouldHandleEvent,
  type SlackTarget,
} from "./listen.ts";

const SLACK_TEXT_LIMIT = 3900;
const SLACK_IMAGE_LIMIT = 20 * 1024 * 1024;
const STOP_DRAIN_TIMEOUT_MS = 3000;
const RUN_COMMANDS = new Set(["steer", "queue"]);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface SlackPlatformOptions {
  apiBase?: string;
  fetch?: typeof fetch;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  connectTimeoutMs?: number;
  stopDrainTimeoutMs?: number;
}

export class SlackPlatform implements Platform {
  readonly name = "slack";
  private readonly client: SlackClient;
  private gateway: Gateway | null = null;
  private botUserId = "";
  private stopped = false;
  private stopAbort: AbortController | null = null;
  private socket: WebSocket | null = null;
  private reconnectLoop: Promise<void> | null = null;
  private readonly deduper = new EventDeduper(500);
  private readonly channelNames = new Map<string, string>();
  private readonly inFlight = new Set<Promise<void>>();
  private cachedDmChannelId: string | undefined;
  private readonly backoffBaseMs: number;
  private readonly backoffMaxMs: number;
  private readonly connectTimeoutMs: number;
  private readonly stopDrainTimeoutMs: number;

  constructor(
    private readonly cfg: Omit<SlackConfig, "enabled" | "botToken" | "appToken"> & { botToken: string; appToken: string },
    private readonly runs: RhoConfig["runs"],
    private readonly commands: CommandRegistry,
    private readonly inbox: string,
    private readonly cron?: { byMessageId(id: string): { output: string } | undefined },
    options: SlackPlatformOptions = {},
  ) {
    this.client = new SlackClient({
      botToken: cfg.botToken,
      appToken: cfg.appToken,
      ...(options.apiBase ? { apiBase: options.apiBase } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    this.backoffBaseMs = options.backoffBaseMs ?? 1000;
    this.backoffMaxMs = options.backoffMaxMs ?? 30_000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.stopDrainTimeoutMs = options.stopDrainTimeoutMs ?? STOP_DRAIN_TIMEOUT_MS;
  }

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
    this.stopped = false;
    this.stopAbort = new AbortController();

    const auth = await this.client.authTest(this.stopAbort.signal);
    this.botUserId = auth.user_id;

    // Establish the first Socket Mode connection before returning from start().
    const first = await this.openSocket();
    this.reconnectLoop = this.maintainSocket(first.closed);
    log.info(`connected as ${auth.user ?? auth.user_id}${auth.team ? ` (${auth.team})` : ""}`, "slack");
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.stopAbort?.abort();
    if (this.socket) {
      try { this.socket.close(); } catch { /* ignore */ }
      this.socket = null;
    }
    if (this.reconnectLoop) {
      await this.reconnectLoop.catch(() => {});
      this.reconnectLoop = null;
    }
    await this.drainInFlight();
    this.stopAbort = null;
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

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(dirname(this.inbox), out)];
  }

  async homePlace(): Promise<string | undefined> {
    const home = this.cfg.homeChannel;
    if (!home) return undefined;
    if (home !== "dm") return `slack:channel-${home}`;
    if (this.cachedDmChannelId) return `slack:dm-${this.cachedDmChannelId}`;
    try {
      const res = await this.client.conversationsOpen(this.cfg.ownerId);
      this.cachedDmChannelId = res.channel.id;
      return `slack:dm-${res.channel.id}`;
    } catch (e) {
      log.warn(`could not open Slack DM with owner for home channel: ${errMsg(e)}`, "slack");
      return undefined;
    }
  }

  async post(place: string, text: string): Promise<string[]> {
    const target = parsePlaceId(place);
    if (!target) {
      log.warn(`cannot post to ${place}: invalid slack place`, "slack");
      return [];
    }
    try {
      return await this.sendReplyPlan(target, text);
    } catch (e) {
      if (e instanceof SlackApiError && (e.code === "not_in_channel" || e.code === "channel_not_found")) {
        log.warn(`cannot post to ${place} (${e.code}); invite the rho bot to that channel first`, "slack");
        return [];
      }
      throw e;
    }
  }

  outgoing(place: string): Outgoing | undefined {
    const target = parsePlaceId(place);
    if (!target) return undefined;
    return this.targetOutgoing(target);
  }

  private track(p: Promise<void>): void {
    this.inFlight.add(p);
    void p.finally(() => this.inFlight.delete(p));
  }

  private async openSocket(): Promise<{ ws: WebSocket; closed: Promise<void> }> {
    const { url } = await this.client.openSocketConnection(this.stopAbort?.signal);
    const ws = new WebSocket(url);
    this.socket = ws;

    const ready = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch { /* ignore */ }
        ready.reject(new Error("Slack Socket Mode connection timed out waiting for hello"));
      }
    }, this.connectTimeoutMs);
    timer.unref?.();

    ws.onmessage = (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : String(ev.data);
      let env: SlackSocketEnvelope;
      try {
        env = JSON.parse(raw) as SlackSocketEnvelope;
      } catch {
        return;
      }
      // Ack immediately before any async work.
      if (env.envelope_id && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ envelope_id: env.envelope_id })); } catch { /* ignore */ }
      }
      if (env.type === "hello") {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          ready.resolve();
        }
        return;
      }
      if (env.type === "disconnect") {
        log.debug(`Slack Socket Mode requested disconnect (${env.reason ?? "unknown"}); reconnecting`, "slack");
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      this.track(
        this.handleEnvelope(env).catch((e) => log.error(`Slack envelope handler failed: ${errMsg(e)}`, "slack")),
      );
    };

    ws.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        ready.reject(new Error("Slack Socket Mode WebSocket error"));
      }
    };

    ws.onclose = () => {
      if (this.socket === ws) this.socket = null;
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        ready.reject(new Error("Slack Socket Mode WebSocket closed before hello"));
      }
      closed.resolve();
    };

    await ready.promise;
    return { ws, closed: closed.promise };
  }

  private async maintainSocket(firstClosed: Promise<void>): Promise<void> {
    await firstClosed;
    let attempt = 0;
    let outageLogged = false;

    while (!this.stopped) {
      const delay = Math.min(this.backoffMaxMs, this.backoffBaseMs * 2 ** Math.min(attempt, 6));
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        const onAbort = () => { clearTimeout(timer); resolve(); };
        this.stopAbort?.signal.addEventListener("abort", onAbort, { once: true });
      });
      if (this.stopped) break;

      try {
        const next = await this.openSocket();
        if (outageLogged) {
          log.info("Slack Socket Mode reconnected", "slack");
          outageLogged = false;
        }
        attempt = 0;
        await next.closed;
      } catch (e) {
        if (this.stopped) break;
        if (!outageLogged) {
          log.warn(`Slack Socket Mode disconnected (will retry): ${errMsg(e)}`, "slack");
          outageLogged = true;
        }
        attempt++;
      }
    }
  }

  /** Exposed for unit tests to feed envelopes directly. */
  async handleEnvelope(env: SlackSocketEnvelope): Promise<void> {
    if (!this.gateway || !env.payload) return;
    if (env.type === "events_api") {
      const event = env.payload.event as SlackMessageEvent | undefined;
      if (event && (event.type === "message" || event.type === "app_mention")) {
        await this.onMessageEvent(event);
      }
    } else if (env.type === "interactive") {
      await this.onInteractive(env.payload);
    } else if (env.type === "slash_commands") {
      await this.onSlashCommand(env.payload);
    }
  }

  private async resolveChannelName(channelId: string): Promise<string | undefined> {
    const cached = this.channelNames.get(channelId);
    if (cached !== undefined) return cached;
    try {
      const info = await this.client.conversationsInfo(channelId);
      const name = info.channel.name;
      if (name) {
        this.channelNames.set(channelId, name);
        return name;
      }
    } catch (e) {
      log.debug(`conversations.info(${channelId}) failed: ${errMsg(e)}`, "slack");
    }
    return undefined;
  }

  private async sendFormatted(target: SlackTarget, markdown: string): Promise<{ ts: string; channel: string }> {
    let mrkdwn: string | undefined;
    try {
      mrkdwn = markdownToSlackMrkdwn(markdown);
    } catch {
      mrkdwn = undefined;
    }
    if (mrkdwn !== undefined) {
      try {
        return await this.client.chatPostMessage({
          channel: target.channelId,
          text: mrkdwn,
          ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        });
      } catch (e) {
        if (!isSlackFormatError(e)) throw e;
        log.debug(`Slack mrkdwn rejected, falling back to plain text: ${errMsg(e)}`, "slack");
      }
    }
    return this.client.chatPostMessage({
      channel: target.channelId,
      text: markdown,
      mrkdwn: false,
      ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
    });
  }

  private async sendReplyPlan(target: SlackTarget, text: string): Promise<string[]> {
    const plan = planReply(text, { limit: SLACK_TEXT_LIMIT, maxMessages: 4 });
    const ids: string[] = [];
    for (const chunk of plan.messages) {
      const sent = await this.sendFormatted(target, chunk);
      ids.push(`${target.channelId}/${sent.ts}`);
    }
    if (plan.file) {
      await this.client.uploadFile({
        channelId: target.channelId,
        ...(target.threadTs ? { threadTs: target.threadTs } : {}),
        filename: plan.file.name,
        bytes: Buffer.from(plan.file.content, "utf8"),
      });
    }
    return ids;
  }

  private readonly progressHubsByTarget = new Map<string, ProgressHub>();

  private targetOutgoing(target: SlackTarget, sourceTs?: string): Outgoing {
    const key = `${target.channelId}/${target.threadTs ?? ""}`;
    let hub = this.progressHubsByTarget.get(key);
    if (!hub) {
      hub = new ProgressHub();
      this.progressHubsByTarget.set(key, hub);
    }
    let progress: ProgressMessage | undefined;
    const startProgress = () => {
      const current = progress ?? new ProgressMessage(
        async (text) => {
          const sent = await this.client.chatPostMessage({
            channel: target.channelId,
            text,
            ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
          });
          return {
            edit: async (next) => {
              await this.client.chatUpdate({ channel: target.channelId, ts: sent.ts, text: next });
            },
            delete: async () => {
              await this.client.chatDelete(target.channelId, sent.ts).catch(() => {});
            },
          };
        },
        { maxChars: 3000, lineChars: 120 },
      );
      progress = current;
      hub.start(current);
      return current;
    };

    return {
      reply: async (text) => { await this.sendReplyPlan(target, text); },
      // Slack bots have no typing indicator outside the Assistants API.
      typing: async () => {},
      progress: (line) => startProgress().update(line),
      detail: (line) => startProgress().detail(line),
      status: (view) => { hub.header(headerFor(view)); },
      finishProgress: async (ok) => {
        const current = progress;
        if (!current) return;
        try { await current.finish(ok, this.runs.cleanupProgress); }
        finally { hub.finish(current); }
      },
      ack: async (kind) => {
        if (!sourceTs) return;
        const name = kind === "steered" ? "leftwards_arrow_with_hook" : "hourglass_flowing_sand";
        await this.client.reactionsAdd(target.channelId, sourceTs, name).catch((e) => {
          log.debug(`reactions.add failed: ${errMsg(e)}`, "slack");
        });
      },
      attach: async (filePath, caption) => {
        const bytes = await readFile(filePath);
        await this.client.uploadFile({
          channelId: target.channelId,
          ...(target.threadTs ? { threadTs: target.threadTs } : {}),
          filename: basename(filePath),
          bytes,
          ...(caption ? { initialComment: markdownToSlackMrkdwn(caption) } : {}),
        });
      },
      approval: async (v) => {
        if (v.fullDetail !== undefined) {
          const chunks = fullDetailMessages(v.fullDetail, 3500);
          if (chunks.length <= FULL_DETAIL_MAX_MESSAGES) {
            for (const c of chunks) {
              await this.client.chatPostMessage({
                channel: target.channelId,
                text: c,
                ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
              });
            }
          } else {
            await this.client.uploadFile({
              channelId: target.channelId,
              ...(target.threadTs ? { threadTs: target.threadTs } : {}),
              filename: "install-list.txt",
              bytes: Buffer.from(v.fullDetail, "utf8"),
              initialComment: "Full list attached.",
            });
          }
        }
        const { text, blocks } = approvalBlocks(v);
        const sent = await this.client.chatPostMessage({
          channel: target.channelId,
          text,
          blocks,
          ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        });
        return {
          settle: async (outcome) => {
            const settled = settledApprovalText(v, outcome);
            await this.client.chatUpdate({
              channel: target.channelId,
              ts: sent.ts,
              text: settled,
              blocks: [],
            });
          },
        };
      },
      // No `secret` method: Slack modals are unmasked and stored by Slack (Q13).
    };
  }

  private async replyBareModel(place: Place, out: Outgoing): Promise<void> {
    const providers = (await this.gateway!.models?.()) ?? [];
    const current = this.gateway!.status(placeId(place)).model;
    await out.reply(formatModelList(providers, current, "/rho model"));
  }

  private async onMessageEvent(ev: SlackMessageEvent): Promise<void> {
    if (!this.gateway) return;
    if (!shouldHandleEvent(ev, this.cfg.ownerId, this.cfg.channels, this.botUserId)) return;
    if (this.deduper.isDuplicate(`${ev.channel}:${ev.ts}`)) return;

    const rawText = cleanSlackText(ev.text ?? "", this.botUserId);
    let text = rawText;
    const typed = text;

    const attachments: IncomingAttachment[] = (ev.files ?? []).flatMap((f) => {
      const url = f.url_private_download ?? f.url_private;
      if (!url) return [];
      return [{
        name: f.name || f.id || "file",
        ...(f.mimetype ? { mimeType: f.mimetype } : {}),
        ...(f.size !== undefined ? { size: f.size } : {}),
        fetch: () => this.client.downloadFile(url),
      }];
    });

    const { images, saved, lines } = await ingestAttachments(attachments, {
      inbox: this.inbox,
      imageLimit: SLACK_IMAGE_LIMIT,
      logScope: "slack",
    });
    for (const line of lines) text = text ? `${text}\n${line}` : line;

    if (!typed && !images.length && !saved && !lines.length) {
      log.debug("ignored a message with nothing to act on", "slack");
      return;
    }

    const dm = isDmChannel(ev.channel, ev.channel_type);
    const inThread = Boolean(ev.thread_ts && ev.thread_ts !== ev.ts);
    const key = placeKey(ev.channel, dm, ev.thread_ts, ev.ts);
    const chName = dm ? undefined : await this.resolveChannelName(ev.channel);
    const place: Place = { platform: "slack", key, title: placeTitle(dm, chName, ev.channel, inThread) };
    const target: SlackTarget = { channelId: ev.channel, ...(inThread ? { threadTs: ev.thread_ts! } : {}) };

    // Cron reply attribution: a message in a thread whose parent ts is a cron post.
    let quoted: string | undefined;
    if (ev.thread_ts) {
      const trigger = this.cron?.byMessageId(`${ev.channel}/${ev.thread_ts}`);
      if (trigger?.output.trim()) quoted = trigger.output;
    }

    const out = this.targetOutgoing(target, ev.ts);
    const matched = this.commands.match(text);
    const cmdName = matched?.command.name;
    if (cmdName === "model" && !matched!.args.trim() && !images.length && this.gateway.models) {
      await this.replyBareModel(place, out);
      return;
    }

    try {
      await this.gateway.message(place, out, text, images.length ? images : undefined, quoted);
    } finally {
      if (cmdName && !RUN_COMMANDS.has(cmdName)) {
        await out.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "slack"));
      }
    }
  }

  private async onInteractive(payload: Record<string, unknown>): Promise<void> {
    if (!this.gateway || payload.type !== "block_actions") return;
    const userId = (payload.user as { id?: string } | undefined)?.id ?? "";
    const channelId = (payload.channel as { id?: string } | undefined)?.id ?? "";
    const actions = Array.isArray(payload.actions) ? (payload.actions as { action_id?: string; value?: string }[]) : [];

    for (const a of actions) {
      const parsed = parseApprovalAction(a.action_id ?? "", a.value ?? "");
      if (!parsed) continue;
      if (userId !== this.cfg.ownerId) {
        if (channelId && userId) {
          await this.client.chatPostEphemeral({ channel: channelId, user: userId, text: "Not for you." }).catch(() => {});
        }
        return;
      }
      const ok = await this.gateway.answerApproval(parsed.id, parsed.choice);
      if (!ok && channelId && userId) {
        await this.client.chatPostEphemeral({
          channel: channelId,
          user: userId,
          text: "This approval is no longer pending.",
        }).catch(() => {});
      }
    }
  }

  private async onSlashCommand(payload: Record<string, unknown>): Promise<void> {
    if (!this.gateway) return;
    const userId = typeof payload.user_id === "string" ? payload.user_id : "";
    const channelId = typeof payload.channel_id === "string" ? payload.channel_id : "";
    const rawText = typeof payload.text === "string" ? payload.text : "";
    if (!channelId) return;

    if (userId !== this.cfg.ownerId) {
      if (userId) {
        await this.client.chatPostEphemeral({ channel: channelId, user: userId, text: "Not for you." }).catch(() => {});
      }
      return;
    }

    const dm = isDmChannel(channelId);
    const chName = dm ? undefined : (typeof payload.channel_name === "string" && payload.channel_name !== "directmessage" ? payload.channel_name : await this.resolveChannelName(channelId));
    const place: Place = {
      platform: "slack",
      key: placeKey(channelId, dm),
      title: placeTitle(dm, chName, channelId, false),
    };
    const target: SlackTarget = { channelId };
    const text = normalizeCommand(rawText, { prefixes: ["/"], bare: true });
    const out = this.targetOutgoing(target);
    const matched = this.commands.match(text);
    const cmdName = matched?.command.name;

    if (cmdName === "model" && !matched!.args.trim() && this.gateway.models) {
      await this.replyBareModel(place, out);
      return;
    }

    try {
      await this.gateway.message(place, out, text);
    } finally {
      if (cmdName && !RUN_COMMANDS.has(cmdName)) {
        await out.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "slack"));
      }
    }
  }
}
