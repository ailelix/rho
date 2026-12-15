import { dirname } from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ApplicationCommandOptionType, AttachmentBuilder, Client, GatewayIntentBits, InteractionContextType, MessageFlags, Partials,
  type AutocompleteInteraction, type ButtonInteraction, type ChatInputCommandInteraction, type Message, type MessageCreateOptions, type ModalSubmitInteraction, type SendableChannels,
  type StringSelectMenuInteraction,
} from "discord.js";
import type { RhoConfig } from "../../config/load.ts";
import type { DiscordConfig } from "../../config/platforms.ts";
import { isRunCommand, type CommandRegistry } from "../../gateway/commands.ts";
import { placeId, type Gateway, type Outgoing, type Place, type Platform } from "../../gateway/platform.ts";
import { log } from "../../log.ts";
import { approvalText } from "../shared/approval-text.ts";
import { ingestAttachments, type TranscribeAudio } from "../shared/attachments.ts";
import { bareRef, keepProvider, modelAt, pageCount, PICKER_TTL_MS, type PickerState } from "../shared/model-list.ts";
import { headerFor, ProgressHub, ProgressMessage } from "../shared/progress.ts";
import { sendFileTool } from "../shared/send-file.ts";
import { planReply, type LongReply } from "../shared/split.ts";
import { approvalButtons, fullDetailPosts, parseApprovalButton } from "./approval.ts";
import { placeKey, shouldHandle, stripBotMention, type IncomingMeta } from "./listen.ts";
import { parsePickerId, pickerMessage, pickerModalId, PICKER_PAGE } from "./model-picker.ts";

const NO_PING = { parse: [] as never[] };
const IMAGE_LIMIT = 20 * 1024 * 1024;
const NO_TEXT_OPTION = new Set(["new", "compact", "help", "status", "context"]);
const ACK_TEXT = { steered: "↪️ Steered.", queued: "⏳ Queued." } as const;
/** Slash commands that hand text to a run: their deferred reply is a confirmation, and the run's reply goes to the channel. */

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function metaOf(m: { authorId: string; authorIsBot: boolean; mentionsBot: boolean }, ch: {
  isDMBased(): boolean; isThread(): boolean; id: string; parentId?: string | null;
}): IncomingMeta {
  return {
    ...m,
    isDM: ch.isDMBased(),
    channelId: ch.id,
    parentChannelId: ch.isThread() ? (ch.parentId ?? null) : null,
  };
}

/** Sends plan.messages from index `from`; the file, if any, goes with the last message (or alone when it was already sent). */
async function sendPlan(channel: SendableChannels, plan: LongReply, from: number): Promise<void> {
  const file = plan.file ? [new AttachmentBuilder(Buffer.from(plan.file.content), { name: plan.file.name })] : undefined;
  const rest = plan.messages.slice(from);
  for (const [i, content] of rest.entries()) {
    const last = i === rest.length - 1;
    await channel.send({ content, ...(last && file ? { files: file } : {}), allowedMentions: NO_PING });
  }
  if (!rest.length && file) await channel.send({ files: file, allowedMentions: NO_PING });
}

const placeOf = (key: string, title: string): Place => ({ platform: "discord", key: key.slice("discord:".length), title });

export class DiscordPlatform implements Platform {
  readonly name = "discord";
  private client: Client | null = null;
  private gateway: Gateway | null = null;

  constructor(
    private readonly cfg: Omit<DiscordConfig, "enabled" | "token"> & { token: string },
    private readonly runs: RhoConfig["runs"],
    private readonly commands: CommandRegistry,
    private readonly inbox: string,
    private readonly isNewPlace: (key: string) => boolean,
    /** The cron triggers, for attributing a reply to one of rho's posted outputs. */
    private readonly cron?: { byMessageId(id: string): { output: string } | undefined },
    /** `[approval] timeout_seconds` in ms: an unanswered secret ask resolves undefined after it. */
    private readonly secretTimeoutMs?: number | (() => number),
    private readonly transcribe?: TranscribeAudio,
  ) {}

  async start(gateway: Gateway): Promise<void> {
    this.gateway = gateway;
    const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.DirectMessages],
      partials: [Partials.Channel],
    });
    this.client = client;
    client.on("messageCreate", (m) => { this.onMessage(m).catch((e) => log.error(`message handler failed: ${errMsg(e)}`, "discord")); });
    client.on("interactionCreate", (i) => {
      if (i.isChatInputCommand()) this.onInteraction(i).catch((e) => log.error(`interaction handler failed: ${errMsg(e)}`, "discord"));
      else if (i.isAutocomplete()) this.onAutocomplete(i).catch((e) => log.error(`autocomplete handler failed: ${errMsg(e)}`, "discord"));
      else if (i.isStringSelectMenu()) this.onSelect(i).catch((e) => log.error(`select handler failed: ${errMsg(e)}`, "discord"));
      else if (i.isButton()) this.onButton(i).catch((e) => log.error(`button handler failed: ${errMsg(e)}`, "discord"));
      else if (i.isModalSubmit()) this.onModal(i).catch((e) => log.error(`modal handler failed: ${errMsg(e)}`, "discord"));
    });
    client.on("error", (e) => log.error(`client error: ${errMsg(e)}`, "discord"));
    const ready = new Promise<void>((resolve) => {
      client.once("clientReady", () => {
        this.registerCommands().catch((e) => log.error(`registering commands failed: ${errMsg(e)}`, "discord")).finally(resolve);
      });
    });
    await client.login(this.cfg.token);
    await ready;
    log.info(`connected as ${client.user?.tag ?? "?"}`, "discord");
  }

  /** The channel a Router place id names, fetched when needed; undefined when it is gone or not sendable. */
  private async channelFor(place: string): Promise<SendableChannels | undefined> {
    const id = /^(?:dm|channel|thread)-(.+)$/.exec(place.slice("discord:".length))?.[1];
    if (!id) return undefined;
    const channel = await this.client?.channels.fetch(id).catch(() => null);
    return channel && channel.isSendable() ? channel : undefined;
  }

  /** `[discord] home_channel`: the owner's DM ("dm", opened on first use) or a channel by id. */
  async homePlace(): Promise<string | undefined> {
    const home = this.cfg.homeChannel;
    if (!home || !this.client) return undefined;
    if (home !== "dm") return `discord:channel-${home}`;
    try {
      const dm = await (await this.client.users.fetch(this.cfg.ownerId)).createDM();
      return `discord:dm-${dm.id}`;
    } catch (e) {
      log.warn(`could not open the owner's DM for the home channel: ${errMsg(e)}`, "discord");
      return undefined;
    }
  }

  /** Posts text into a place by its Router id, for cron; the ids come back so a reply can be attributed. */
  async post(place: string, text: string): Promise<string[]> {
    const channel = await this.channelFor(place);
    if (!channel) {
      log.warn(`cannot post to ${place}: the channel is gone`, "discord");
      return [];
    }
    const ids: string[] = [];
    for (const content of planReply(text).messages) {
      const sent = await channel.send({ content, allowedMentions: NO_PING });
      ids.push(sent.id);
    }
    return ids;
  }

  private readonly statusChains = new Map<string, Promise<void>>();

  /** An Outgoing for any place by its Router id; the channel is resolved when each method is called. */
  outgoing(place: string): Outgoing | undefined {
    if (!place.startsWith("discord:") || !/^(?:dm|channel|thread)-.+$/.test(place.slice("discord:".length))) return undefined;
    // Resolved on first use and kept, so a progress line and its finish share one message.
    let resolved: Outgoing | undefined;
    const via = async <T>(f: (o: Outgoing) => Promise<T>): Promise<T | undefined> => {
      if (!resolved) {
        const channel = await this.channelFor(place);
        if (!channel) {
          log.warn(`output for ${place}: the channel is gone`, "discord");
          return undefined;
        }
        resolved = this.channelOutgoing(channel);
      }
      return f(resolved);
    };
    return {
      reply: async (t) => { await via((o) => o.reply(t)); },
      typing: async () => { await via((o) => o.typing()); },
      progress: async (l) => { await via((o) => o.progress(l)); },
      detail: async (l) => { await via((o) => o.detail?.(l) ?? Promise.resolve()); },
      finishProgress: async (ok) => { await via((o) => o.finishProgress(ok)); },
      status: (view) => {
        const previous = this.statusChains.get(place) ?? Promise.resolve();
        const next = previous.catch(() => {}).then(async () => { await via(async (o) => { o.status?.(view); }); });
        this.statusChains.set(place, next);
        const clear = () => { if (this.statusChains.get(place) === next) this.statusChains.delete(place); };
        void next.then(clear, clear);
      },
      ack: async () => {},
      attach: async (path, caption) => { await via((o) => o.attach(path, caption)); },
      approval: async (v) => {
        const h = await via((o) => o.approval(v));
        return h ?? { settle: async () => {} };
      },
      secret: (name, signal) => this.askSecret(place, name, signal),
    };
  }

  /** A pending secret ask: its button opens a modal, whose submission resolves it. */
  private readonly secretAsks = new Map<string, { resolve(v: string | undefined): void; channel: SendableChannels }>();

  /** Posts a button that opens a modal for the value; the value resolves the ask and never travels further. */
  private async askSecret(place: string, name: string, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    const channel = await this.channelFor(place);
    if (!channel || signal?.aborted) return undefined;
    return this.askSecretIn(channel, name, signal);
  }

  /** The same ask in a channel already in hand (a message's channel): every attached session asks too. */
  private async askSecretIn(channel: SendableChannels, name: string, signal?: AbortSignal): Promise<string | undefined> {
    if (signal?.aborted) return undefined;
    const id = crypto.randomUUID();
    const done = Promise.withResolvers<string | undefined>();
    const ask = { resolve: done.resolve, channel, message: undefined as unknown as { edit(o: unknown): Promise<unknown> } | undefined };
    this.secretAsks.set(id, ask);
    ask.message = await channel.send({
      content: `🔑 **${name}**: rho needs this secret for an MCP server. It goes into \`.env\` and is never shown to the model.`,
      components: [{ type: 1, components: [{ type: 2, style: 1, label: "Enter secret", custom_id: `secret:${id}` }] }],
      allowedMentions: NO_PING,
    }).catch((e) => { log.warn(`secret prompt failed: ${errMsg(e)}`, "discord"); return undefined; });
    if (ask.message === undefined) {
      this.secretAsks.delete(id);
      done.resolve(undefined);
      return done.promise;
    }
    const onAbort = () => done.resolve(undefined);
    signal?.addEventListener("abort", onAbort, { once: true });
    // The same timeout as any approval prompt: after it the ask settles unanswered and the button dies.
    const timeoutMs = (typeof this.secretTimeoutMs === "function" ? this.secretTimeoutMs() : this.secretTimeoutMs) ?? 300_000;
    const timer = setTimeout(() => {
      done.resolve(undefined);
      void ask.message?.edit({ content: `🔑 **${name}**: not entered in time.`, components: [] }).catch(() => {});
    }, timeoutMs);
    return done.promise.finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      this.secretAsks.delete(id);
      void ask.message?.edit({ components: [{ type: 1, components: [{ type: 2, style: 1, label: "Enter secret", custom_id: `secret:${id}`, disabled: true }] }] }).catch(() => {});
    });
  }

  async stop(): Promise<void> {
    for (const ask of this.secretAsks.values()) ask.resolve(undefined);
    this.secretAsks.clear();
    await this.client?.destroy();
    this.client = null;
  }

  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(dirname(this.inbox), out)];
  }

  private async registerCommands(): Promise<void> {
    const defs = this.commands.list().flatMap((c) =>
      [c.name, ...c.aliases].map((name) => ({
        name,
        description: c.description.slice(0, 100),
        contexts: [InteractionContextType.Guild, InteractionContextType.BotDM],
        // /skill takes a free-text task, so it cannot use Discord's native subcommands beside that option.
        options: c.name === "skill"
          ? [
            { name: "name", description: "Skill name", type: ApplicationCommandOptionType.String as const, required: true, autocomplete: true },
            { name: "task", description: "Task", type: ApplicationCommandOptionType.String as const, required: false, autocomplete: true },
          ]
          : c.subcommands
          ? c.subcommands.map((sc) => ({
            name: sc.name, description: sc.description.slice(0, 100), type: ApplicationCommandOptionType.Subcommand as const,
            options: sc.arg === undefined ? [] : [{
              name: "text", description: sc.arg.slice(0, 100), type: ApplicationCommandOptionType.String as const,
              required: !sc.arg.startsWith("["),
            }],
          }))
          : NO_TEXT_OPTION.has(c.name) ? [] : [{
            name: "text", description: c.usage || "Text", type: ApplicationCommandOptionType.String as const, required: false,
            ...(c.complete ? { autocomplete: true } : {}),
          }],
      })));
    await this.client?.application?.commands.set(defs);
  }

  private readonly progressHubsByChannel = new Map<string, ProgressHub>();

  private channelOutgoing(channel: SendableChannels, message?: Message): Outgoing {
    const send = (o: MessageCreateOptions) => channel.send({ ...o, allowedMentions: NO_PING });
    let hub = this.progressHubsByChannel.get(channel.id);
    if (!hub) {
      hub = new ProgressHub();
      this.progressHubsByChannel.set(channel.id, hub);
    }
    let progress: ProgressMessage | undefined;
    const startProgress = () => {
      const current = progress ?? new ProgressMessage(async (text) => {
        const sent = await send({ content: text });
        return {
          edit: async (t) => { await sent.edit({ content: t, allowedMentions: NO_PING }); },
          delete: async () => { await sent.delete(); },
        };
      }, { maxChars: 2000, lineChars: 120 });
      progress = current;
      hub.start(current);
      return current;
    };
    return {
      reply: (text) => sendPlan(channel, planReply(text), 0),
      typing: async () => { await channel.sendTyping(); },
      progress: (line) => startProgress().update(line),
      detail: (line) => startProgress().detail(line),
      status: (view) => { hub.header(headerFor(view)); },
      finishProgress: async (ok) => {
        const current = progress;
        if (!current) return;
        try { await current.finish(ok, this.runs.cleanupProgress); }
        finally { hub.finish(current); }
      },
      ack: async (kind) => { await message?.react(kind === "steered" ? "↪️" : "⏳"); },
      attach: async (path, caption) => { await send({ files: [{ attachment: path }], content: caption }); },
      approval: async (v) => {
        if (v.fullDetail !== undefined) {
          for (const post of fullDetailPosts(v.fullDetail)) await send(post);
        }
        const sent = await send({ content: approvalText(v), components: [approvalButtons(v)] });
        return {
          settle: async (outcome) => { await sent.edit({ content: approvalText(v, outcome), components: [], allowedMentions: NO_PING }); },
        };
      },
      secret: (name, signal) => this.askSecretIn(channel, name, signal),
    };
  }

  private async onMessage(m: Message): Promise<void> {
    if (!this.gateway || !this.client?.user) return;
    const botId = this.client.user.id;
    const meta = metaOf(
      { authorId: m.author.id, authorIsBot: m.author.bot, mentionsBot: m.mentions.has(botId, { ignoreEveryone: true, ignoreRoles: true }) },
      m.channel,
    );
    if (!shouldHandle(meta, this.cfg.ownerId, this.cfg.channels)) return;
    if (!m.channel.isSendable()) return;

    let text = stripBotMention(m.content, botId);
    const typed = text;
    const isVoiceMessage = Boolean(m.flags?.has(MessageFlags.IsVoiceMessage));
    const { images, saved, lines } = await ingestAttachments(
      [...m.attachments.values()].map((a) => ({
        name: a.name,
        ...(a.contentType ? { mimeType: a.contentType } : {}),
        size: a.size,
        ...(isVoiceMessage && (!a.contentType || a.contentType.startsWith("audio/")) ? { voice: true } : {}),
        fetch: async () => {
          const res = await fetch(a.url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return Buffer.from(await res.arrayBuffer());
        },
      })),
      {
        inbox: this.inbox,
        imageLimit: IMAGE_LIMIT,
        logScope: "discord",
        ...(this.transcribe ? { transcribe: this.transcribe } : {}),
      },
    );
    for (const line of lines) text += `\n${line}`;

    // A bare mention or a sticker leaves nothing to act on.
    if (!typed && !images.length && !saved) {
      log.debug("ignored a message with nothing to act on", "discord");
      return;
    }

    const key = placeKey(meta);
    if (m.channel.isThread() && this.isNewPlace(key) && !this.commands.match(text)) {
      const starter = await m.channel.fetchStarterMessage().catch(() => null);
      if (starter?.content) text = `[Thread started from: "${starter.content}"]\n\n${text}`;
    }

    const title = m.channel.isDMBased() ? "DM" : `${m.channel.isThread() ? "thread" : "#"}${"name" in m.channel ? ` ${m.channel.name}` : ""}`.trim();
    // A reply to a cron message brings that output back as context, once, for this run only.
    const quoted = await this.quotedFrom(m);
    const out = this.channelOutgoing(m.channel, m);
    const matched = this.commands.match(text);
    const cmdName = matched?.command.name;
    if (cmdName === "model" && !matched!.args.trim() && !images.length && this.gateway.models) {
      await m.channel.send({ ...(await this.openPicker(placeOf(key, title), m.channel)), allowedMentions: NO_PING });
      return;
    }
    try {
      await this.gateway.message(placeOf(key, title), out, text, images.length ? images : undefined, quoted);
    } finally {
      if (cmdName && !isRunCommand(matched)) {
        await out.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "discord"));
      }
    }
  }

  /** The cron output a reply is answering, when the replied-to message is one rho posted for a trigger. */
  private async quotedFrom(m: Message): Promise<string | undefined> {
    const ref = m.reference?.messageId;
    if (!ref) return undefined;
    const t = this.cron?.byMessageId(ref);
    return t?.output.trim() ? t.output : undefined;
  }

  /** Open model pickers by id: where each was opened, and what it shows. */
  private readonly pickers = new Map<string, PickerState & { place: Place; channel: SendableChannels }>();

  /** A new picker for a place: the lists (refreshed first when stale) and the model in use. */
  private async openPicker(place: Place, channel: SendableChannels): Promise<{ content: string; components: never[] }> {
    const providers = (await this.gateway!.models?.()) ?? [];
    const current = this.gateway!.status(placeId(place)).model;
    const id = Math.random().toString(36).slice(2, 10);
    const first = providers.findIndex((p) => current.startsWith(`${p.id}/`));
    const state = { current, providers, provider: Math.max(0, first), page: 0, place, channel };
    if (first >= 0) {
      const at = providers[first]!.models.findIndex((m) => m.ref === bareRef(current));
      if (at >= 0) state.page = Math.floor(at / PICKER_PAGE);
    }
    this.pickers.set(id, state);
    setTimeout(() => this.pickers.delete(id), PICKER_TTL_MS).unref?.();
    return pickerMessage(id, state) as { content: string; components: never[] };
  }

  /** The picker an interaction is for, after the owner check; answers the interaction itself when there is none. */
  private async pickerFor(i: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction, id: string) {
    if (i.user.id !== this.cfg.ownerId) {
      await i.reply({ content: "Not for you.", ephemeral: true });
      return undefined;
    }
    const s = this.pickers.get(id);
    if (!s) await i.reply({ content: "This picker has expired. Run /model again.", ephemeral: true });
    return s;
  }

  /** Runs `/model <arg>` for the picker's place; the picker message becomes the command's answer. */
  private async applyPicked(i: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction, id: string, arg: string): Promise<void> {
    const s = this.pickers.get(id)!;
    this.pickers.delete(id);
    if (!i.deferred && !i.replied) await i.deferUpdate();
    const base = this.channelOutgoing(s.channel);
    const out: Outgoing = {
      ...base,
      reply: async (t) => {
        await i.editReply({ content: t, components: [], allowedMentions: NO_PING }).catch(() => base.reply(t));
      },
    };
    try {
      await this.gateway!.message(s.place, out, `/model ${arg}`);
    } finally {
      await base.finishProgress(true).catch(() => undefined);
    }
  }

  private async onSelect(i: StringSelectMenuInteraction): Promise<void> {
    const parsed = parsePickerId(i.customId);
    if (!parsed || !this.gateway) return;
    const s = await this.pickerFor(i, parsed.id);
    if (!s) return;
    const value = i.values[0] ?? "";
    if (parsed.action === "prov") {
      s.provider = Number(value) || 0;
      s.page = 0;
      await i.update(pickerMessage(parsed.id, s) as never);
      return;
    }
    const m = modelAt(s, value);
    if (parsed.action === "model" && m) await this.applyPicked(i, parsed.id, m.ref);
  }

  private async onPickerButton(i: ButtonInteraction, id: string, action: string): Promise<void> {
    const s = await this.pickerFor(i, id);
    if (!s) return;
    if (action === "prev" || action === "next") {
      const pages = pageCount(s.providers[s.provider], PICKER_PAGE);
      s.page = Math.min(pages - 1, Math.max(0, s.page + (action === "next" ? 1 : -1)));
      await i.update(pickerMessage(id, s) as never);
    } else if (action === "refresh") {
      await i.deferUpdate();
      const was = s.providers[s.provider]?.id;
      s.providers = (await this.gateway!.models?.({ force: true })) ?? [];
      s.provider = keepProvider(s.providers, was);
      s.page = 0;
      await i.editReply(pickerMessage(id, s) as never);
    } else if (action === "reset") {
      await this.applyPicked(i, id, "reset");
    } else if (action === "type") {
      await i.showModal({
        title: "Model",
        custom_id: pickerModalId(id),
        components: [{ type: 1, components: [{ type: 4, custom_id: "ref", label: "provider/model", style: 1, required: true, value: s.current.slice(0, 4000) }] }],
      });
    }
  }

  private async onPickerModal(i: ModalSubmitInteraction): Promise<void> {
    const id = i.customId.slice("mpmodal:".length);
    if (!(await this.pickerFor(i, id))) return;
    const ref = i.fields.getTextInputValue("ref").trim();
    if (!ref) {
      await i.reply({ content: "Nothing typed.", ephemeral: true });
      return;
    }
    await this.applyPicked(i, id, ref);
  }

  private async onAutocomplete(i: AutocompleteInteraction): Promise<void> {
    if (!this.gateway || i.user.id !== this.cfg.ownerId) return;
    const option = i.options.getFocused(true);
    const focusedObject = typeof option === "string" ? undefined : option;
    const focused = focusedObject ? String(focusedObject.value) : option;
    let items;
    if (i.commandName === "skill" && focusedObject?.name === "task") {
      const name = i.options.getString("name");
      items = name === "remove"
        ? this.gateway.complete(`/skill remove ${focused}`).map((item) => ({ ...item, value: item.value.replace(/^remove\s+/, "") }))
        : [];
    } else {
      items = this.gateway.complete(`/${i.commandName} ${focused}`);
    }
    const clip = (text: string) => text.slice(0, 100);
    await i.respond(items.slice(0, 25).map(({ value, label }) => ({ name: clip(label), value: clip(value) })));
  }

  /** A secret modal's submission: the value settles the ask, empty leaves it unanswered. */
  private async onModal(i: ModalSubmitInteraction): Promise<void> {
    if (i.customId.startsWith("mpmodal:")) return this.onPickerModal(i);
    if (!i.customId.startsWith("secretmodal:")) return;
    if (i.user.id !== this.cfg.ownerId) {
      await i.reply({ content: "Not for you.", ephemeral: true });
      return;
    }
    const ask = this.secretAsks.get(i.customId.slice("secretmodal:".length));
    if (!ask) {
      await i.reply({ content: "This secret is no longer being asked for.", ephemeral: true });
      return;
    }
    const value = i.fields.getTextInputValue("value");
    ask.resolve(value === "" ? undefined : value);
    await i.reply({ content: value === "" ? "Left empty." : "Set.", ephemeral: true });
  }

  private async onButton(i: ButtonInteraction): Promise<void> {
    if (!this.gateway) return;
    const picker = parsePickerId(i.customId);
    if (picker) return this.onPickerButton(i, picker.id, picker.action);
    // A secret ask's button opens a modal; the value it returns settles the ask.
    if (i.customId.startsWith("secret:")) {
      if (i.user.id !== this.cfg.ownerId) {
        await i.reply({ content: "Not for you.", ephemeral: true });
        return;
      }
      const id = i.customId.slice("secret:".length);
      const ask = this.secretAsks.get(id);
      if (!ask) {
        await i.reply({ content: "This secret is no longer being asked for.", ephemeral: true });
        return;
      }
      await i.showModal({
        title: "Secret",
        custom_id: `secretmodal:${id}`,
        components: [{ type: 1, components: [{ type: 4, custom_id: "value", label: "The value", style: 1, required: false }] }],
      });
      return;
    }
    const parsed = parseApprovalButton(i.customId);
    if (!parsed) return;
    if (i.user.id !== this.cfg.ownerId) {
      await i.reply({ content: "Not for you.", ephemeral: true });
      return;
    }
    await i.deferUpdate();
    if (!(await this.gateway.answerApproval(parsed.id, parsed.choice))) {
      await i.followUp({ content: "This approval is no longer pending.", ephemeral: true });
    }
  }

  private async onInteraction(i: ChatInputCommandInteraction): Promise<void> {
    if (!this.gateway) return;
    if (i.user.id !== this.cfg.ownerId) {
      await i.reply({ content: "Not for you.", ephemeral: true });
      return;
    }
    await i.deferReply();
    const channel = i.channel ?? (await this.client?.channels.fetch(i.channelId));
    if (!channel?.isSendable()) {
      await i.editReply({ content: "Cannot reply in this channel.", allowedMentions: NO_PING });
      return;
    }
    const sub = i.options.getSubcommand(false);
    const arg = i.options.getString("text");
    const skillName = i.commandName === "skill" ? i.options.getString("name")?.trim() : undefined;
    const skillTask = skillName !== undefined ? i.options.getString("task")?.trim() : undefined;
    if (i.commandName === "model" && !arg?.trim() && this.gateway.models) {
      const pickerMeta = metaOf({ authorId: i.user.id, authorIsBot: false, mentionsBot: false }, channel);
      const pickerTitle = channel.isDMBased() ? "DM" : "name" in channel ? `#${channel.name}` : "channel";
      await i.editReply({ ...(await this.openPicker(placeOf(placeKey(pickerMeta), pickerTitle), channel)), allowedMentions: NO_PING });
      return;
    }
    const text = skillName !== undefined
      ? `/skill ${skillName}${skillTask ? ` ${skillTask}` : ""}`
      : `/${i.commandName}${sub ? ` ${sub}` : ""}${arg ? ` ${arg}` : ""}`;
    const meta = metaOf({ authorId: i.user.id, authorIsBot: false, mentionsBot: false }, channel);
    const base = this.channelOutgoing(channel);

    // The first reply or ack fills the deferred interaction; later replies go to the channel. The token can
    // expire during a long run, so a failed edit falls back to a normal channel message.
    let answered = false;
    // Once something is posted below the deferred reply (progress, an approval, a file), filling the deferred reply
    // would put the result above it, out of sight: the result goes to the channel and the deferred reply points down.
    let postedBelow = false;
    // A command with start text fills the deferred reply at once, so the owner sees it began; that text then stays above.
    let startShown = false;
    const confirm = async (content: string) => {
      answered = true;
      await i.editReply({ content, allowedMentions: NO_PING }).catch((e) => log.warn(`editReply failed: ${errMsg(e)}`, "discord"));
    };
    const below = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A): R => { postedBelow = true; return f(...a); };
    const out: Outgoing = {
      ...base,
      progress: below(base.progress),
      ...(base.detail ? { detail: below(base.detail) } : {}),
      attach: below(base.attach),
      approval: below(base.approval),
      ...(base.secret ? { secret: below(base.secret) } : {}),
      reply: async (t) => {
        if (!answered && postedBelow && !startShown) await confirm("↓ The result is below.");
        // With start text above and output below, the result goes to the bottom too, leaving the start text in place.
        if (!answered && startShown && postedBelow) answered = true;
        if (!answered) {
          answered = true;
          const plan = planReply(t);
          try {
            await i.editReply({ content: plan.messages[0]!, allowedMentions: NO_PING });
            await sendPlan(channel, plan, 1);
            return;
          } catch (e) {
            log.warn(`editReply failed, sending to channel: ${errMsg(e)}`, "discord");
          }
        }
        await base.reply(t);
      },
      // There is no message to react to: the ack is the interaction's answer.
      ack: async (kind) => { if (!answered) await confirm(ACK_TEXT[kind]); },
    };
    const title = channel.isDMBased() ? "DM" : "name" in channel ? `#${channel.name}` : "channel";
    const matched = this.commands.match(text);
    const startText = matched?.command.started?.(matched.args);
    if (startText) {
      startShown = true;
      await i.editReply({ content: startText, allowedMentions: NO_PING }).catch((e) => log.warn(`editReply failed: ${errMsg(e)}`, "discord"));
    }
    try {
      await this.gateway.message(placeOf(placeKey(meta), title), out, text);
    } finally {
      if (!isRunCommand(matched)) {
        await base.finishProgress(true).catch((e) => log.warn(`progress finish failed: ${errMsg(e)}`, "discord"));
      }
    }
    if (answered) return;
    // /steer or /queue on an idle place started a run; its reply comes later, in the channel.
    if (isRunCommand(matched)) await confirm(ACK_TEXT.queued);
    else await i.deleteReply().catch(() => undefined);
  }
}
