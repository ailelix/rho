/**
 * The cron tools and `/cron`. `cron_history` and `cron_list` are read tier: they show rho's own entries and
 * triggers and never need approval. `cron_add` and `cron_control` are write tier: approval asks the owner before
 * any of them ("creates or changes a cron entry"), and a `cron_add` with pre-grants is once-only.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { preGrantProblem } from "../config/rule-syntax.ts";
import { ConfigError } from "../config/load.ts";
import type { Command, CommandContext } from "../gateway/commands.ts";
import type { Place } from "../gateway/platform.ts";
import { placeId } from "../gateway/platform.ts";
import { parseCron, parseOnce, nextAfter, type Schedule } from "./schedule.ts";
import { SILENT_PLACE, entryName, type CronEntry, type CronGate, type CronStore } from "./store.ts";
import { newWebhookToken } from "./webhook-token.ts";
import { gateProblem, parseGate, type GateResult } from "./watch/gate.ts";
import { itemHash, splitItems } from "./watch/items.ts";
import type { WatchStore } from "./watch/store.ts";

export interface ToolResult {
  content: { type: "text"; text: string }[];
  details: undefined;
  isError?: boolean;
}

const result = (text: string, isError = false): ToolResult => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

const when = (e: CronEntry): string =>
  e.schedule.kind === "once"
    ? `once at ${e.schedule.at.toISOString()}`
    : e.schedule.kind === "webhook"
      ? `on webhook · /hook/${e.id}`
      : `every ${e.schedule.expr}`;

const shorten = (s: string, max = 80): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** One entry as a line, for the tools and `/cron`. */
export function describeEntry(e: CronEntry): string {
  const state = e.paused ? "paused" : e.schedule.kind === "webhook" ? "ready" : e.nextAt ? `next ${e.nextAt.toISOString()}` : "finished";
  const role = e.role && (e.role !== "cron" || e.kind === "watch") ? ` (${e.role})` : "";
  const target = e.place === SILENT_PLACE ? "(silent)" : e.place;
  const name = e.name ? ` "${e.name}"` : "";
  const what = e.kind === "watch"
    ? `${e.schedule.kind === "webhook" ? "webhook" : gateLabel(e.gate)} · ${shorten(e.criteria ?? "")}`
    : shorten(e.body);
  return `${e.id.slice(0, 8)}${name} ${e.kind}${role} ${when(e)} → ${target} (${state}): ${what}`;
}

/** A gate as lists show it: the MCP call, or the script. */
export function gateLabel(gate: CronGate | undefined): string {
  if (!gate) return "no gate";
  return gate.type === "mcp" ? `mcp ${gate.server}.${gate.tool}` : `script ${gate.script}`;
}

/** The agent's own trigger history: read tier, no approval. */
export function cronHistoryTool(store: CronStore): ToolDefinition<typeof historyParams> {
  return {
    name: "cron_history",
    label: "Cron history",
    description: "Read the cron triggers rho has run: their entries, times, status and output.",
    parameters: historyParams,
    async execute(_id, args) {
      let entryId: string | undefined;
      if (args.entry !== undefined) {
        const entry = findEntry(store, args.entry);
        if (!entry) return result(`No cron entry ${args.entry}.`, true);
        entryId = entry.id;
      }
      const rows = store.history({
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(entryId !== undefined ? { entryId } : {}),
      });
      if (!rows.length) return result("No cron triggers have run.");
      return result(rows.map((t) => {
        const entry = store.get(t.entryId);
        const head = `${t.at.toISOString()} ${t.status} ${entry ? entryName(entry) : t.entryId}`;
        return t.output ? `${head}\n  ${shorten(t.output, 400)}` : head;
      }).join("\n"));
    },
  };
}

const historyParams = Type.Object({
  limit: Type.Optional(Type.Number({ description: "How many triggers to show, newest first (default 50)" })),
  entry: Type.Optional(Type.String({ description: "Only this entry's triggers (its id, or the first 8 characters)" })),
});

const emptyParams = Type.Object({});
const controlParams = Type.Object({
  id: Type.String({ description: "The entry's id, or its first 8 characters" }),
  action: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("delete")]),
});

const gateParams = Type.Optional(Type.Object({
  type: Type.Union([Type.Literal("mcp"), Type.Literal("script")]),
  server: Type.Optional(Type.String()),
  tool: Type.Optional(Type.String()),
  args: Type.Optional(Type.Object({}, { additionalProperties: true })),
  script: Type.Optional(Type.String()),
}, { additionalProperties: true }));

const addParams = Type.Object({
  name: Type.String({ description: 'A short name for the entry, a few words saying what it does ("Morning news digest")' }),
  kind: Type.Union([Type.Literal("task"), Type.Literal("job"), Type.Literal("watch")], { description: "A task is a prompt; a job is a script; a watch checks a gate and reports important new items." }),
  body: Type.Optional(Type.String({ description: "The task's prompt, or the job's script name under cron/scripts (or an absolute path); ignored for a watch" })),
  schedule: Type.String({ description: 'A five-field cron expression ("0 9 * * 1-5"), a one-off time ("2026-11-20 09:00"), or "webhook"' }),
  pre_grants: Type.Optional(Type.Array(Type.String(), { description: "Allow rules this entry's runs may use, e.g. Bash(rm -r*). They never override a hard limit." })),
  gate: gateParams,
  criteria: Type.Optional(Type.String({ description: "For a watch: the owner's instructions, followed as written: which new items to tell them about and how (\"only interview invites and rejections\", \"relay everything\"). Required." })),
  place: Type.Optional(Type.String({ description: 'For a watch: the Router place to post into ("discord:dm-123"); defaults to the home channel of the platform you are in' })),
  role: Type.Optional(Type.String({ description: "For a watch: the role that triages (default smol)" })),
  dedup: Type.Optional(Type.Boolean({ description: "For a webhook watch: skip identical payloads received within 10 minutes (default true)" })),
});

const editParams = Type.Object({
  id: Type.String({ description: "The entry's id, or its first 8 characters" }),
  name: Type.Optional(Type.String({ description: "New short name" })),
  schedule: Type.Optional(Type.String({ description: 'New five-field cron expression ("0 9 * * 1-5"), one-off time ("2026-11-20 09:00"), or "webhook"' })),
  body: Type.Optional(Type.String({ description: "New task prompt, or job script path" })),
  pre_grants: Type.Optional(Type.Array(Type.String(), { description: "Replacement allow rules this entry's runs may use" })),
  gate: gateParams,
  criteria: Type.Optional(Type.String({ description: "For a watch: new instructions (which items to tell the owner about, and how)" })),
  role: Type.Optional(Type.String({ description: "For a watch: the role that triages" })),
  dedup: Type.Optional(Type.Boolean({ description: "For a webhook watch: skip identical payloads received within 10 minutes" })),
});

export interface WatchToolDeps {
  store: WatchStore;
  /** Why the gate cannot be saved, or undefined when it can. */
  validateGate(gate: CronGate): string | undefined;
  /** Runs the gate once, for creation and a changed gate. */
  runGate(entry: CronEntry): Promise<GateResult>;
}

export interface CronToolContext {
  store: CronStore;
  timeZone: string;
  now(): Date;
  /** The job timeout a new entry gets, from `[cron] job_timeout_seconds`. */
  timeoutSeconds: number;
  /** The place the agent is talking in; an entry is always created for it. */
  ownPlace(): Place;
  scheduler: { nudge(): void };
  onCreated?(entry: CronEntry): void;
  /** Watches' state and gate; absent when cron runs without watch support. */
  watch?: WatchToolDeps;
  /** A platform's home channel, for a watch created without an explicit place. */
  homePlaceOf?(place: Place): Promise<string | undefined>;
}

/**
 * The tools that create, pause, resume and delete entries. `write` tier through the tool name, which is what
 * plan 3's tier table keys on.
 */
export function cronTools(c: CronToolContext): ToolDefinition[] {
  const add: ToolDefinition<typeof addParams> = {
    name: "cron_add",
    label: "Add a cron entry",
    description: "Create a cron entry in this place: a task (a prompt rho runs), a job (a script), or a watch (a gate whose important new items rho reports).",
    parameters: addParams,
    async execute(_id, args) {
      try {
        for (const g of args.pre_grants ?? []) {
          const problem = preGrantProblem(g);
          if (problem !== undefined) return result(`Not created: the pre-grant ${g} is refused: ${problem}. Give a narrow rule such as Bash(npm test*) or Write(/path/to/dir/**).`, true);
        }
        const name = args.name.trim();
        if (!name) return result("Not created: give the entry a short name.", true);
        const schedule = scheduleOf(args.schedule, c.timeZone, c.now());
        if (args.dedup !== undefined && (args.kind !== "watch" || schedule.kind !== "webhook")) {
          return result("Not created: dedup only applies to a webhook watch.", true);
        }
        const now = c.now();
        if (args.kind === "watch") return await addWatch({ name, schedule, now, args });

        const body = args.body ?? "";
        if (!body.trim()) return result("Not created: a task or job needs a body.", true);
        const place = placeId(c.ownPlace());
        if (args.kind === "task" && (!place || place === SILENT_PLACE || !/^([a-z]+):(.+)$/.test(place))) {
          return result("Not created: task entries require a target place (only upkeep entries may be silent).", true);
        }
        const createdToken = schedule.kind === "webhook" ? newWebhookToken() : undefined;
        const entry = c.store.add({
          name,
          kind: args.kind,
          body,
          schedule,
          place,
          preGrants: args.pre_grants ?? [],
          paused: false,
          timeoutSeconds: c.timeoutSeconds,
          ...(createdToken ? { webhookTokenHash: createdToken.hash } : {}),
          now,
          timeZone: c.timeZone,
        });
        c.scheduler.nudge();
        c.onCreated?.(entry);
        return result(
          createdToken
            ? `Created ${entry.id}: ${describeEntry(entry)}\nPOST /hook/${entry.id}\nToken (shown once): ${createdToken.token}`
            : `Created ${entry.id}: ${describeEntry(entry)}`,
        );
      } catch (e) {
        if (e instanceof ConfigError) return result(e.message, true);
        throw e;
      }
    },
  };

  /**
   * A watch: validate the gate, place and criteria, run the gate once, and mark every current item seen.
   * Nothing is triaged or posted, so the first scheduled check reports only what changed after creation.
   * A failed gate leaves no entry: an entry that cannot check is not worth keeping.
   * Webhook watches have no gate and no baseline: they triage each received payload directly.
   */
  async function addWatch(o: { name: string; schedule: Schedule; now: Date; args: Static<typeof addParams> }): Promise<ToolResult> {
    const w = c.watch;
    if (!w) return result("Not created: watches are not available in this process.", true);
    const criteria = o.args.criteria?.trim() ?? "";
    if (!criteria) return result("Not created: a watch needs criteria: the owner's instructions for which items to tell them about, and how.", true);

    const isWebhook = o.schedule.kind === "webhook";
    let gate: CronGate | undefined;
    if (isWebhook) {
      if (o.args.gate !== undefined) return result("Not created: a webhook watch has no gate.", true);
    } else {
      if (o.args.gate === undefined) return result("Not created: a watch needs a gate ({type: \"mcp\", ...} or {type: \"script\", ...}).", true);
      const parsed = parseGate(o.args.gate);
      if (typeof parsed === "string") return result(`Not created: ${parsed}.`, true);
      const problem = w.validateGate(parsed);
      if (problem) return result(`Not created: ${problem}.`, true);
      gate = parsed;
    }

    const own = c.ownPlace();
    const explicit = o.args.place?.trim();
    const place = explicit || (await c.homePlaceOf?.(own)) || "";
    if (!place || place === SILENT_PLACE || !/^([a-z]+):(.+)$/.test(place)) {
      return result("Not created: a watch needs a place to post into. Name one with place, or create it from a platform that has a home channel.", true);
    }
    const role = o.args.role?.trim() || "smol";
    const createdToken = isWebhook ? newWebhookToken() : undefined;
    const entry = c.store.add({
      name: o.name,
      kind: "watch",
      body: "",
      criteria,
      ...(gate ? { gate } : {}),
      schedule: o.schedule,
      place,
      preGrants: o.args.pre_grants ?? [],
      paused: false,
      timeoutSeconds: c.timeoutSeconds,
      role,
      ...(isWebhook ? { dedup: o.args.dedup ?? true, webhookTokenHash: createdToken!.hash } : {}),
      now: o.now,
      timeZone: c.timeZone,
    });
    if (isWebhook) {
      c.scheduler.nudge();
      c.onCreated?.(entry);
      return result(`Created ${entry.id}: ${describeEntry(entry)}\nPOST /hook/${entry.id}\nToken (shown once): ${createdToken!.token}`);
    }
    const gateResult = await w.runGate(entry);
    if (!gateResult.ok) {
      c.store.remove(entry.id);
      return result(`Not created: the gate failed: ${gateResult.error}`, true);
    }
    const current = splitItems(gateResult.output, gate!.type);
    w.store.markSeen(entry.id, current.map(itemHash), o.now);
    w.store.reset(entry.id, o.now);
    c.scheduler.nudge();
    c.onCreated?.(entry);
    return result(`Created ${entry.id}: ${describeEntry(entry)} (seeded ${current.length} current item${current.length === 1 ? "" : "s"}; nothing triaged)`);
  }

  const listTool: ToolDefinition<typeof emptyParams> = {
    name: "cron_list",
    label: "List cron entries",
    description: "List the cron entries that fire into this and other places.",
    parameters: emptyParams,
    async execute() {
      const entries = c.store.list();
      return result(entries.length ? entries.map(describeEntry).join("\n") : "No cron entries.");
    },
  };

  const control: ToolDefinition<typeof controlParams> = {
    name: "cron_control",
    label: "Pause, resume or delete a cron entry",
    description: "Pause, resume or delete an entry by its id.",
    parameters: controlParams,
    async execute(_id, args) {
      const entry = findEntry(c.store, args.id);
      if (!entry) return result(`No cron entry ${args.id}.`, true);
      if (args.action === "delete") c.store.remove(entry.id);
      else if (args.action === "pause") c.store.update(entry.id, { paused: true });
      else c.store.update(entry.id, { paused: false, nextAt: nextAfter(entry.schedule, c.timeZone, c.now()) });
      if (args.action === "resume") c.scheduler.nudge();
      return result(`${args.action === "delete" ? "Deleted" : args.action === "pause" ? "Paused" : "Resumed"} ${entry.id.slice(0, 8)}.`);
    },
  };

  const edit: ToolDefinition<typeof editParams> = {
    name: "cron_edit",
    label: "Edit a cron entry",
    description: "Change an existing cron entry's name, schedule, prompt/script body, pre-grants, or a watch's gate, criteria and role. Kind and place do not change.",
    parameters: editParams,
    async execute(_id, args) {
      const entry = findEntry(c.store, args.id);
      if (!entry) return result(`No cron entry ${args.id}.`, true);
      const touched = [args.name, args.schedule, args.body, args.pre_grants, args.gate, args.criteria, args.role, args.dedup];
      if (touched.every((v) => v === undefined)) {
        return result("Provide at least one of name, schedule, body, pre_grants, gate, criteria, role, or dedup to change.", true);
      }
      try {
        const patch: Partial<Omit<CronEntry, "id" | "createdAt">> = {};
        if (args.pre_grants !== undefined) {
          for (const g of args.pre_grants) {
            const problem = preGrantProblem(g);
            if (problem !== undefined) return result(`Not updated: the pre-grant ${g} is refused: ${problem}. Give a narrow rule such as Bash(npm test*) or Write(/path/to/dir/**).`, true);
          }
          patch.preGrants = args.pre_grants;
        }
        const nextSchedule = args.schedule !== undefined ? scheduleOf(args.schedule, c.timeZone, c.now()) : entry.schedule;
        const wasWebhook = entry.schedule.kind === "webhook";
        const isWebhook = nextSchedule.kind === "webhook";
        let shownToken: string | undefined;
        if (args.schedule !== undefined) {
          patch.schedule = nextSchedule;
          patch.nextAt = nextAfter(nextSchedule, c.timeZone, c.now());
          if (!wasWebhook && isWebhook) {
            const created = newWebhookToken();
            patch.webhookTokenHash = created.hash;
            shownToken = created.token;
          } else if (wasWebhook && !isWebhook) {
            patch.webhookTokenHash = undefined;
            patch.dedup = undefined;
          }
        }
        if (args.dedup !== undefined) {
          if (entry.kind !== "watch" || !isWebhook) {
            return result("Not updated: dedup only applies to a webhook watch.", true);
          }
          patch.dedup = args.dedup;
        } else if (!wasWebhook && isWebhook && entry.kind === "watch" && entry.dedup === undefined) {
          patch.dedup = true;
        }
        if (args.name !== undefined) {
          if (!args.name.trim()) return result("Name cannot be empty.", true);
          patch.name = args.name.trim();
        }
        if (entry.kind === "watch") {
          if (args.body !== undefined) return result("A watch has no body; change criteria instead.", true);
          if (args.criteria !== undefined) {
            const criteria = args.criteria.trim();
            if (!criteria) return result("Criteria cannot be empty.", true);
            patch.criteria = criteria;
          }
          if (args.role !== undefined) {
            patch.role = args.role.trim() || "smol";
          }
          if (isWebhook) {
            if (args.gate !== undefined) return result("Not updated: a webhook watch has no gate.", true);
            if (!wasWebhook) patch.gate = undefined;
          } else if (wasWebhook && args.gate === undefined && !entry.gate) {
            return result("Not updated: a timed watch needs a gate.", true);
          }
          if (args.gate !== undefined) {
            const w = c.watch;
            if (!w) return result("Not updated: watches are not available in this process.", true);
            const gate = parseGate(args.gate);
            if (typeof gate === "string") return result(`Not updated: ${gate}.`, true);
            const problem = w.validateGate(gate);
            if (problem) return result(`Not updated: ${problem}.`, true);
            // Run the new gate before saving it: a broken gate must not replace a working one.
            const gateResult = await w.runGate({ ...entry, gate });
            if (!gateResult.ok) return result(`Not updated: the gate failed: ${gateResult.error}`, true);
            patch.gate = gate;
            const current = splitItems(gateResult.output, gate.type);
            c.store.update(entry.id, patch);
            w.store.markSeen(entry.id, current.map(itemHash), c.now());
            w.store.reset(entry.id, c.now());
            c.scheduler.nudge();
            const updated = c.store.get(entry.id)!;
            return result(`Updated ${entry.id.slice(0, 8)}: ${describeEntry(updated)} (seeded ${current.length} current item${current.length === 1 ? "" : "s"})`);
          }
        } else {
          if (args.criteria !== undefined) return result("Only a watch has criteria.", true);
          if (args.gate !== undefined) return result("Only a watch has a gate.", true);
          if (args.role !== undefined) return result("Only a watch has an editable role.", true);
          if (args.body !== undefined) {
            if (!args.body.trim()) return result("Body cannot be empty.", true);
            patch.body = args.body;
          }
        }
        c.store.update(entry.id, patch);
        if (args.schedule !== undefined && !entry.paused) c.scheduler.nudge();
        const updated = c.store.get(entry.id)!;
        return result(
          shownToken
            ? `Updated ${entry.id.slice(0, 8)}: ${describeEntry(updated)}\nPOST /hook/${entry.id}\nToken (shown once): ${shownToken}`
            : `Updated ${entry.id.slice(0, 8)}: ${describeEntry(updated)}`,
        );
      } catch (e) {
        if (e instanceof ConfigError) return result(e.message, true);
        throw e;
      }
    },
  };

  // The four are one list to the engine; each keeps its own parameter type above.
  return [add, listTool, control, edit] as unknown as ToolDefinition[];
}

/** A schedule from the tool's text: `"webhook"`, a time in the zone, or a cron expression. */
export function scheduleOf(text: string, timeZone: string, now: Date): Schedule {
  const t = text.trim();
  if (t === "webhook") return { kind: "webhook" };
  // A one-off is a wall time ("2026-11-20 09:00") or an ISO instant; anything with five words is a cron.
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(t) || /[zZ]|[+-]\d{2}:?\d{2}$/.test(t) && t.includes("-")) {
    return { kind: "once", at: parseOnce(t, timeZone, now) };
  }
  return { kind: "cron", expr: parseCron(t) };
}

/** An entry by full id or by the 8 characters `/cron` shows. */
export function findEntry(store: CronStore, idOrPrefix: string): CronEntry | undefined {
  const key = idOrPrefix.trim();
  if (!key) return undefined;
  return store.get(key) ?? store.list().find((e) => e.id.startsWith(key));
}

export interface CronCommandContext {
  store: CronStore;
  timeZone: string;
  now(): Date;
  /** The job timeout a new entry gets, from `[cron] job_timeout_seconds`. */
  timeoutSeconds: number;
  scheduler: { nudge(): void };
}

/** `/cron` — list, add, pause, resume, delete, token. */
export function cronCommand(c: CronCommandContext): Command {
  return {
    name: "cron",
    icon: "⏰",
    aliases: [],
    usage: "[list | add <when> <text> | pause <id> | resume <id> | delete <id> | token <id>]",
    description: "List or change cron entries",
    subcommands: [
      { name: "list", description: "List cron entries" },
      { name: "add", description: "Add a task: a cron expression, \"YYYY-MM-DD HH:MM\", or \"webhook\", then what to do", arg: "<when> <text>" },
      { name: "pause", description: "Pause an entry", arg: "<id>" },
      { name: "resume", description: "Resume an entry", arg: "<id>" },
      { name: "delete", description: "Delete an entry", arg: "<id>" },
      { name: "token", description: "Reset a webhook entry's token", arg: "<id>" },
    ],
    async run(ctx: CommandContext): Promise<string> {
      const args = ctx.args.trim();
      if (!args || args === "list") {
        const entries = c.store.list();
        return entries.length ? entries.map(describeEntry).join("\n") : "No cron entries.";
      }
      const [verb, ...rest] = args.split(/\s+/);
      if (verb === "add") return runAdd(c, ctx, rest.join(" "));
      if (verb === "token") {
        const id = rest[0];
        if (!id) return "Usage: /cron token <id>";
        const entry = findEntry(c.store, id);
        if (!entry) return `No cron entry ${id}.`;
        if (entry.schedule.kind !== "webhook") return `Entry ${entry.id.slice(0, 8)} is not a webhook entry.`;
        const { token, hash } = newWebhookToken();
        c.store.setWebhookToken(entry.id, hash);
        return `Reset token for ${entry.id.slice(0, 8)} (POST /hook/${entry.id}).\nToken (shown once): ${token}`;
      }
      if (verb === "pause" || verb === "resume" || verb === "delete") {
        const id = rest[0];
        if (!id) return `Usage: /cron ${verb} <id>`;
        const entry = findEntry(c.store, id);
        if (!entry) return `No cron entry ${id}.`;
        if (verb === "delete") c.store.remove(entry.id);
        else if (verb === "pause") c.store.update(entry.id, { paused: true });
        else c.store.update(entry.id, { paused: false, nextAt: nextAfter(entry.schedule, c.timeZone, c.now()) });
        if (verb === "resume") c.scheduler.nudge();
        return `${verb === "delete" ? "Deleted" : verb === "pause" ? "Paused" : "Resumed"} ${entry.id.slice(0, 8)}.`;
      }
      return "Usage: /cron [list | add <when> <text> | pause <id> | resume <id> | delete <id> | token <id>]";
    },
  };
}

function runAdd(c: CronCommandContext, ctx: CommandContext, text: string): string {
  // `add <when> <text>`: the when is "webhook", two wall-time words, or five cron words, and the rest is the body.
  const words = text.trim().split(/\s+/);
  let schedule: Schedule | undefined;
  let at = 0;
  if (words[0] === "webhook") {
    schedule = { kind: "webhook" };
    at = 1;
  } else {
    // Five words is a cron expression; two is a wall time. With exactly five there is no body, which is refused below.
    for (const n of [5, 2]) {
      if (words.length < n) continue;
      try {
        schedule = scheduleOf(words.slice(0, n).join(" "), c.timeZone, c.now());
        at = n;
        break;
      } catch { /* try the other shape */ }
    }
  }
  if (!schedule) return "I could not read that time. Use a cron expression, \"YYYY-MM-DD HH:MM\", or \"webhook\".";
  const body = words.slice(at).join(" ");
  if (!body) return "A cron entry needs something to do.";
  // `add` always makes a task: a bare sentence is something for rho to do, not a script path. A job is made by
  // the cron_add tool (which names the script) or by an entry the agent creates with a path.
  const place = placeId(ctx.place);
  if (!place || place === SILENT_PLACE || !/^([a-z]+):(.+)$/.test(place)) {
    return "Task entries require a target place (only upkeep entries may be silent).";
  }
  const createdToken = schedule.kind === "webhook" ? newWebhookToken() : undefined;
  const entry = c.store.add({
    kind: "task",
    body,
    schedule,
    place,
    preGrants: [],
    paused: false,
    timeoutSeconds: c.timeoutSeconds,
    ...(createdToken ? { webhookTokenHash: createdToken.hash } : {}),
    now: c.now(),
    timeZone: c.timeZone,
  });
  c.scheduler.nudge();
  return createdToken
    ? `Created ${entry.id.slice(0, 8)}: ${describeEntry(entry)}\nPOST /hook/${entry.id}\nToken (shown once): ${createdToken.token}`
    : `Created ${entry.id.slice(0, 8)}: ${describeEntry(entry)}`;
}

