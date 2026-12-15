import { randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RuleFile } from "../approval/rules.ts";
import { preGrantProblem } from "../config/rule-syntax.ts";
import type { WebInstallCallbacks } from "../install/wiring.ts";
import { applyMcp, removeMcp, removeSkill, renameMcpAuthState } from "../install/apply.ts";
import { installedSkills } from "../install/inventory.ts";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { loadRhoMcpConfig } from "../mcp/config.ts";
import { CronStore, SILENT_PLACE, entryName, type CronEntry, type CronGate } from "../cron/store.ts";
import { newWebhookToken } from "../cron/webhook-token.ts";
import type { Scheduler } from "../cron/scheduler.ts";
import { nextAfter, parseCron, parseOnce, type Schedule } from "../cron/schedule.ts";
import { itemHash, splitItems } from "../cron/watch/items.ts";
import { parseGate } from "../cron/watch/gate.ts";
import type { WatchToolDeps } from "../cron/tools.ts";
import { SOUL_MAX_BYTES, soulPath } from "../engine/soul.ts";
import { cap, fits, type MemoryLimits, type MemoryName, type MemoryPaths } from "../memory/files.ts";
import { validateNote } from "../memory/guard.ts";
import { searchNotes, SLUG_RE, type NoteIndex } from "../memory/notes.ts";
import { ensureUpkeepEntry } from "../cron/upkeep-entry.ts";
import { UPKEEP_SEEDED_KEY } from "../memory/upkeep.ts";
import { UPKEEP_MANUAL_LAST_KEY } from "../memory/upkeep-run.ts";
import { readConfigText, renderEnv, writeConfig } from "../config/write.ts";
import type { MetaStore } from "../store/db.ts";
import { decodeParam, json, type WebRequestContext } from "./server.ts";

export interface InstallPromptView {
  promptId: string;
  kind: "confirm" | "secret";
  message: string;
}

export interface InstallJobState {
  id: string;
  request: string;
  status: "running" | "waiting" | "done" | "error";
  text?: string;
  installed?: boolean;
  isError?: boolean;
  pendingPrompt?: InstallPromptView;
}

interface InternalInstallJob {
  state: InstallJobState;
  ac: AbortController;
  resolvePrompt?: (value: unknown) => void;
}

export interface Settings2Options {
  dataDir: string;
  workspace: string;
  cronStore: CronStore;
  metaStore: MetaStore;
  /** Watches' state and gate; absent in tests that do not create watches. */
  watch?: WatchToolDeps;
  /** Resolves at request time because the scheduler is installed after this handler is constructed. */
  scheduler?: () => Scheduler | undefined;
  timeZone: string;
  cronTimeoutSeconds: number;
  memPaths: MemoryPaths;
  memLimits: MemoryLimits;
  notes?: { index: NoteIndex; dir: string; noteBytes: number };
  /** Applies a successful owner edit to every loaded session and returns how many were marked. */
  onOwnerEdit?: () => number;
  /** Whether MEMORY.md, USER.md and notes are enabled; SOUL.md remains available when false. Defaults to true. */
  memoryEnabled?: boolean;
  /** Places cron output can go, for the form's picker (home channels first). */
  places?: () => Promise<{ id: string; title: string; home: boolean }[]>;
  ruleFile?: RuleFile;
  rulesPath?: string;
  runInstall: (
    request: string,
    callbacks: WebInstallCallbacks,
    signal?: AbortSignal,
  ) => Promise<{ text: string; isError?: boolean; installed?: boolean }>;
  runUpkeepNow: () => Promise<unknown>;
  refreshLive: () => Promise<string>;
}

export interface Settings2HostDeps extends Settings2Options {
  agentDir: string;
  configFile: string;
  envFile: string;
  env: Record<string, string | undefined>;
  updateApprovalConfig: (mode: "ask" | "auto", policy: string) => Promise<{ ok: true; data: unknown } | { ok: false; error: string }>;
}

/**
 * Approval rules that still name a renamed MCP server: rules name a server by its namespace (`mcp__<name>`, alone,
 * with `__<tool>` or with a `(…)` pattern). They are not rewritten; the owner is told which to update.
 */
function staleRuleWarnings(ruleFile: RuleFile | undefined, oldName: string, newName: string): string[] {
  if (!ruleFile) return [];
  const ns = mcpNamespace(oldName);
  const raw = ruleFile.rawRules();
  const stale = [...raw.allow, ...raw.ask, ...raw.deny].filter((r) => r === ns || r.startsWith(`${ns}__`) || r.startsWith(`${ns}(`));
  return stale.map((r) => `rules.toml still names the old server "${oldName}": ${r} (rename it to ${mcpNamespace(newName)} to keep it)`);
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function serializeCronEntry(e: CronEntry, watch?: WatchToolDeps) {
  const state = e.kind === "watch" ? watch?.store.state(e.id) : undefined;
  return {
    id: e.id,
    kind: e.kind,
    // `name` is what the owner set (null when none); `label` is what lists show, falling back to the body.
    name: e.name ?? null,
    label: entryName(e),
    body: e.body,
    schedule:
      e.schedule.kind === "cron"
        ? { kind: "cron", expr: e.schedule.expr }
        : e.schedule.kind === "webhook"
          ? { kind: "webhook" }
          : { kind: "once", at: e.schedule.at.getTime() },
    place: e.place,
    preGrants: e.preGrants,
    paused: e.paused,
    nextAt: e.nextAt ? e.nextAt.getTime() : null,
    timeoutSeconds: e.timeoutSeconds,
    createdAt: e.createdAt.getTime(),
    ...(e.role ? { role: e.role } : {}),
    ...(e.upkeep ? { upkeep: e.upkeep } : {}),
    ...(e.gate ? { gate: e.gate } : {}),
    ...(e.criteria ? { criteria: e.criteria } : {}),
    ...(e.kind === "watch" && e.schedule.kind === "webhook" ? { dedup: e.dedup !== false } : {}),
    ...(state ? {
      watch: {
        lastCheckAt: state.lastCheckAt?.getTime() ?? null,
        lastNoticeAt: state.lastNoticeAt?.getTime() ?? null,
        gateOk: state.gateOk ?? null,
        gateError: state.gateError ?? null,
      },
    } : {}),
  };
}

class InstallCoordinator {
  private readonly jobs = new Map<string, InternalInstallJob>();

  start(
    request: string,
    runInstall: Settings2Options["runInstall"],
  ): InstallJobState {
    const id = randomUUID();
    const ac = new AbortController();
    const job: InternalInstallJob = {
      state: { id, request, status: "running" },
      ac,
    };
    this.jobs.set(id, job);
    while (this.jobs.size > 20) {
      const oldest = this.jobs.keys().next().value;
      if (!oldest) break;
      this.jobs.get(oldest)?.ac.abort();
      this.jobs.delete(oldest);
    }

    const askPrompt = <T>(kind: "confirm" | "secret", message: string): Promise<T | undefined> =>
      new Promise((resolve) => {
        if (ac.signal.aborted) {
          resolve(undefined);
          return;
        }
        const promptId = randomUUID();
        job.state.pendingPrompt = { promptId, kind, message };
        job.state.status = "waiting";
        const settle = (val: unknown) => {
          ac.signal.removeEventListener("abort", onAbort);
          delete job.state.pendingPrompt;
          job.resolvePrompt = undefined;
          job.state.status = "running";
          resolve(val as T | undefined);
        };
        const onAbort = () => settle(kind === "confirm" ? false : undefined);
        ac.signal.addEventListener("abort", onAbort, { once: true });
        job.resolvePrompt = settle;
      });

    void runInstall(
      request,
      {
        ask: async (detail) => (await askPrompt<boolean>("confirm", detail)) === true,
        secret: async (name) => askPrompt<string>("secret", name),
      },
      ac.signal,
    )
      .then((res) => {
        delete job.state.pendingPrompt;
        job.resolvePrompt = undefined;
        job.state.status = res.isError ? "error" : "done";
        job.state.text = res.text;
        if (res.installed !== undefined) job.state.installed = res.installed;
        if (res.isError !== undefined) job.state.isError = res.isError;
      })
      .catch((e) => {
        delete job.state.pendingPrompt;
        job.resolvePrompt = undefined;
        job.state.status = "error";
        job.state.text = errMsg(e);
        job.state.isError = true;
      });

    return this.snapshot(job.state);
  }

  get(id: string): InstallJobState | undefined {
    const job = this.jobs.get(id);
    return job ? this.snapshot(job.state) : undefined;
  }

  answer(id: string, promptId: string, body: { confirm?: unknown; value?: unknown; cancel?: unknown }): boolean {
    const job = this.jobs.get(id);
    if (!job || job.state.pendingPrompt?.promptId !== promptId || !job.resolvePrompt) {
      return false;
    }
    if (body.cancel === true) {
      job.ac.abort();
      job.resolvePrompt?.(job.state.pendingPrompt.kind === "confirm" ? false : undefined);
      return true;
    }
    if (job.state.pendingPrompt.kind === "confirm") {
      job.resolvePrompt(Boolean(body.confirm));
    } else {
      const val = typeof body.value === "string" && body.value !== "" ? body.value : undefined;
      job.resolvePrompt(val);
    }
    return true;
  }

  private snapshot(s: InstallJobState): InstallJobState {
    return {
      ...s,
      ...(s.pendingPrompt ? { pendingPrompt: { ...s.pendingPrompt } } : {}),
    };
  }
}

export function createSettings2Handler(deps: Settings2HostDeps) {
  const installer = new InstallCoordinator();

  const MAX_EDITABLE_BYTES = 1024 * 1024;

  function readEditableFile(path: string, maxBytes: number): {
    content: string;
    bytes: number;
    maxBytes: number;
    overLimit: boolean;
    mtimeMs: number | null;
    error?: string;
  } {
    let diskBytes = 0;
    let mtimeMs: number | null = null;
    try {
      const st = statSync(path);
      if (!st.isFile()) {
        return { content: "", bytes: 0, maxBytes, overLimit: false, mtimeMs, error: `${path} is not a file` };
      }
      diskBytes = st.size;
      mtimeMs = st.mtimeMs;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return { content: "", bytes: 0, maxBytes, overLimit: false, mtimeMs };
      }
      return { content: "", bytes: 0, maxBytes, overLimit: false, mtimeMs, error: `${path}: ${errMsg(e)}` };
    }
    if (diskBytes > MAX_EDITABLE_BYTES) {
      return {
        content: "",
        bytes: diskBytes,
        maxBytes,
        overLimit: true,
        mtimeMs,
        error: `${path} is ${diskBytes} bytes (too large to edit in the browser)`,
      };
    }
    try {
      const content = readFileSync(path, "utf8");
      const bytes = Buffer.byteLength(content, "utf8");
      return {
        content,
        bytes,
        maxBytes,
        overLimit: bytes > maxBytes,
        mtimeMs,
      };
    } catch (e) {
      return { content: "", bytes: diskBytes, maxBytes, overLimit: false, mtimeMs, error: `${path}: ${errMsg(e)}` };
    }
  }

  function buildMemoryView() {
    const upkeepEntry = deps.cronStore.list().find((e) => e.upkeep);
    const cronTrig = upkeepEntry
      ? deps.cronStore.history({ entryId: upkeepEntry.id, limit: 1 })[0]
      : undefined;
    let manualTrig: { id: string; at: number; status: string; output: string } | undefined;
    const rawManual = deps.metaStore.get(UPKEEP_MANUAL_LAST_KEY);
    if (rawManual) {
      try {
        manualTrig = JSON.parse(rawManual) as { id: string; at: number; status: string; output: string };
      } catch {
        // ignore malformed metadata
      }
    }
    const cronView = cronTrig
      ? { id: cronTrig.id, at: cronTrig.at.getTime(), status: cronTrig.status, output: cronTrig.output }
      : undefined;
    const lastTrigger =
      cronView && manualTrig
        ? cronView.at >= manualTrig.at
          ? cronView
          : manualTrig
        : cronView ?? manualTrig ?? null;

    return {
      memoryEnabled: deps.memoryEnabled ?? true,
      files: {
        memory: readEditableFile(deps.memPaths.memory, cap("memory", deps.memLimits)),
        user: readEditableFile(deps.memPaths.user, cap("user", deps.memLimits)),
        soul: readEditableFile(soulPath(deps.agentDir), SOUL_MAX_BYTES),
      },
      noteMaxBytes: deps.notes?.noteBytes ?? 2048,
      upkeep: {
        entry: upkeepEntry ? serializeCronEntry(upkeepEntry) : null,
        lastTrigger,
      },
    };
  }

  function writeSecretsToEnv(secrets: Record<string, string>): string | undefined {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(secrets)) {
      const name = k.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        return `Invalid environment variable name "${name}"`;
      }
      if (v !== "") clean[name] = v;
    }
    if (!Object.keys(clean).length) return undefined;
    const existingEnv = readConfigText(deps.envFile) ?? "";
    const existingCfg = readConfigText(deps.configFile) ?? "";
    const nextEnv = renderEnv(existingEnv, clean);
    writeConfig({ configFile: deps.configFile, envFile: deps.envFile, config: existingCfg, env: nextEnv });
    for (const [k, v] of Object.entries(clean)) deps.env[k] = v;
    return undefined;
  }

  function parseScheduleInput(scheduleKind: unknown, scheduleValue: unknown, now: Date): Schedule | string {
    if (scheduleKind === "webhook") return { kind: "webhook" };
    const val = typeof scheduleValue === "string" ? scheduleValue.trim() : "";
    if (!val) return "Schedule value is required";
    if (scheduleKind === "cron") {
      try {
        return { kind: "cron", expr: parseCron(val) };
      } catch (e) {
        return errMsg(e);
      }
    }
    if (scheduleKind === "once") {
      try {
        return { kind: "once", at: parseOnce(val, deps.timeZone, now) };
      } catch (e) {
        return errMsg(e);
      }
    }
    return `Unsupported schedule kind: ${String(scheduleKind)}`;
  }

  function collectEnvRefs(...records: unknown[]): string[] {
    const refs: string[] = [];
    for (const rec of records) {
      if (!rec || typeof rec !== "object") continue;
      for (const v of Object.values(rec as Record<string, unknown>)) {
        if (typeof v !== "string") continue;
        for (const m of v.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g)) {
          if (m[1]) refs.push(m[1]);
        }
      }
    }
    return refs;
  }

  return async function handleSettings2Api(ctx: WebRequestContext): Promise<Response | undefined> {
    const { req, url } = ctx;

    // --- MCP ---
    if (url.pathname === "/api/mcp" && req.method === "GET") {
      const loaded = loadRhoMcpConfig(deps.agentDir);
      return json({
        servers: loaded.servers.map((s) => ({ name: s.name, ...s.config })),
        errors: loaded.errors,
      });
    }

    if (url.pathname === "/api/mcp" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as {
        name?: unknown;
        transport?: unknown;
        command?: unknown;
        args?: unknown;
        url?: unknown;
        exposure?: unknown;
        env?: unknown;
        headers?: unknown;
        secrets?: unknown;
        replace?: unknown;
        /** The name the server had when the form opened; differs from `name` on a rename. */
        previousName?: unknown;
      } | null;
      if (!body || typeof body.name !== "string" || !body.name.trim()) {
        return json({ error: "Server name is required" }, 400);
      }
      const name = body.name.trim();
      const transport = body.transport === "http" ? "http" : "stdio";
      const exposure = typeof body.exposure === "string" && body.exposure ? body.exposure : "deferred";
      if (!["codemode", "deferred", "direct", "hidden"].includes(exposure)) {
        return json({ error: `Invalid exposure: ${exposure}` }, 400);
      }
      if (transport === "http") {
        if (typeof body.url !== "string" || !body.url.trim()) {
          return json({ error: "Server URL is required for HTTP transport" }, 400);
        }
      } else {
        if (typeof body.command !== "string" || !body.command.trim()) {
          return json({ error: "Command is required for stdio transport" }, 400);
        }
      }

      const previousName = typeof body.previousName === "string" && body.previousName.trim() ? body.previousName.trim() : undefined;
      const renaming = body.replace === true && previousName !== undefined && previousName !== name;
      const oldName = renaming ? previousName : name;
      const configured = body.replace === true ? loadRhoMcpConfig(deps.agentDir).servers : [];
      const existing = configured.find((s) => s.name === oldName);
      if (renaming) {
        if (!existing) return json({ error: `No MCP server named "${oldName}"` }, 400);
        const ns = mcpNamespace(name);
        if (configured.some((s) => s.name !== oldName && (s.name === name || mcpNamespace(s.name) === ns))) {
          return json({ error: `MCP server "${name}" already exists` }, 400);
        }
      }
      const server: Record<string, unknown> = existing
        ? { ...(existing.config as unknown as Record<string, unknown>), exposure }
        : { exposure };

      if (existing) {
        const existingTransport = typeof server.url === "string" ? "http" : "stdio";
        if (existingTransport !== transport) {
          delete server.type;
        }
      }

      if (transport === "http") {
        server.url = (body.url as string).trim();
        if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
          server.headers = body.headers;
        } else {
          delete server.headers;
        }
        delete server.command;
        delete server.args;
        delete server.env;
        delete server.cwd;
      } else {
        server.command = (body.command as string).trim();
        if (Array.isArray(body.args)) {
          server.args = body.args.map((a) => String(a)).filter(Boolean);
        } else {
          delete server.args;
        }
        if (body.env && typeof body.env === "object" && !Array.isArray(body.env)) {
          server.env = body.env;
        } else {
          delete server.env;
        }
        delete server.url;
        delete server.headers;
        delete server.oauth;
        delete server.auth;
      }

      const secretNames: string[] = [];
      if (body.secrets && typeof body.secrets === "object" && !Array.isArray(body.secrets)) {
        const secErr = writeSecretsToEnv(body.secrets as Record<string, string>);
        if (secErr) return json({ error: secErr }, 400);
        secretNames.push(...Object.keys(body.secrets));
      }
      // Allow ${VAR} references already declared in env/headers or newly saved secrets.
      secretNames.push(...collectEnvRefs(server.env, server.headers));

      if (existing) {
        removeMcp({ agentDir: deps.agentDir, name: oldName });
        const applied = applyMcp({ agentDir: deps.agentDir, name, server, secretNames });
        if ("error" in applied) {
          const rollbackConfig = existing.config as unknown as Record<string, unknown>;
          applyMcp({
            agentDir: deps.agentDir,
            name: oldName,
            server: rollbackConfig,
            secretNames: collectEnvRefs(rollbackConfig.env, rollbackConfig.headers),
          });
          try { chmodSync(join(deps.agentDir, "mcp.json"), 0o600); } catch { /* ignore */ }
          return json({ error: applied.error }, 400);
        }
      } else {
        const applied = applyMcp({ agentDir: deps.agentDir, name, server, secretNames });
        if ("error" in applied) return json({ error: applied.error }, 400);
      }

      try { chmodSync(join(deps.agentDir, "mcp.json"), 0o600); } catch { /* ignore */ }
      const warnings: string[] = [];
      if (renaming) {
        try {
          renameMcpAuthState(deps.agentDir, oldName, name);
        } catch (e) {
          warnings.push(`Could not move the OAuth sign-in of "${oldName}"; sign in again: ${errMsg(e)}`);
        }
        warnings.push(...staleRuleWarnings(deps.ruleFile, oldName, name));
      }
      const loaded = loadRhoMcpConfig(deps.agentDir);
      return json({
        servers: loaded.servers.map((s) => ({ name: s.name, ...s.config })),
        errors: loaded.errors,
        applied: deps.onOwnerEdit?.() ?? 0,
        ...(warnings.length ? { warnings } : {}),
      });
    }

    if (url.pathname.startsWith("/api/mcp/") && req.method === "DELETE") {
      const name = decodeParam(url.pathname.slice("/api/mcp/".length));
      if (name === undefined) return json({ error: "Invalid MCP server name encoding" }, 400);
      const removed = removeMcp({ agentDir: deps.agentDir, name });
      if ("error" in removed) return json({ error: removed.error }, 404);
      try { chmodSync(join(deps.agentDir, "mcp.json"), 0o600); } catch { /* ignore */ }
      const loaded = loadRhoMcpConfig(deps.agentDir);
      return json({ servers: loaded.servers.map((s) => ({ name: s.name, ...s.config })), errors: loaded.errors, applied: deps.onOwnerEdit?.() ?? 0 });
    }

    // --- Skills ---
    if (url.pathname === "/api/skills" && req.method === "GET") {
      return json({ skills: installedSkills(deps.agentDir) });
    }

    if (url.pathname.startsWith("/api/skills/") && req.method === "DELETE") {
      const name = decodeParam(url.pathname.slice("/api/skills/".length));
      if (name === undefined) return json({ error: "Invalid skill name encoding" }, 400);
      const removed = removeSkill({ agentDir: deps.agentDir, name });
      if ("error" in removed) return json({ error: removed.error }, 404);
      return json({ skills: installedSkills(deps.agentDir) });
    }

    // --- Install pipeline ---
    if (url.pathname === "/api/install/start" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as { request?: unknown } | null;
      if (!body || typeof body.request !== "string" || !body.request.trim()) {
        return json({ error: "request is required" }, 400);
      }
      return json(installer.start(body.request.trim(), deps.runInstall));
    }

    if (url.pathname.startsWith("/api/install/") && req.method === "GET") {
      const id = decodeParam(url.pathname.slice("/api/install/".length));
      if (id === undefined) return json({ error: "Invalid install job id encoding" }, 400);
      const job = installer.get(id);
      if (!job) return json({ error: "Install job not found" }, 404);
      return json(job);
    }

    if (url.pathname.startsWith("/api/install/") && url.pathname.endsWith("/answer") && req.method === "POST") {
      const id = decodeParam(url.pathname.slice("/api/install/".length, -"/answer".length));
      if (id === undefined) return json({ error: "Invalid install job id encoding" }, 400);
      const body = (await req.json().catch(() => null)) as { promptId?: unknown; confirm?: unknown; value?: unknown; cancel?: unknown } | null;
      if (!body || typeof body.promptId !== "string") return json({ error: "promptId is required" }, 400);
      if (!installer.answer(id, body.promptId, body)) {
        return json({ error: "Install prompt is no longer active" }, 409);
      }
      return json({ ok: true, state: installer.get(id) });
    }

    if (url.pathname === "/api/refresh" && req.method === "POST") {
      const message = await deps.refreshLive();
      return json({ ok: true, message });
    }

    // --- Cron ---
    if (url.pathname === "/api/places" && req.method === "GET") {
      return json({ places: deps.places ? await deps.places() : [] });
    }

    if (url.pathname === "/api/cron" && req.method === "GET") {
      return json({
        entries: deps.cronStore.list().map((e) => serializeCronEntry(e, deps.watch)),
      });
    }

    if (url.pathname === "/api/cron" && req.method === "POST") {
      const body = (await req.json().catch(() => null)) as {
        kind?: unknown;
        name?: unknown;
        scheduleKind?: unknown;
        scheduleValue?: unknown;
        place?: unknown;
        role?: unknown;
        body?: unknown;
        preGrants?: unknown;
        paused?: unknown;
        timeoutSeconds?: unknown;
        gate?: unknown;
        criteria?: unknown;
        dedup?: unknown;
      } | null;
      if (!body) return json({ error: "Invalid JSON" }, 400);
      const kind = body.kind === "job" || body.kind === "task" || body.kind === "watch" ? body.kind : null;
      if (!kind) return json({ error: "kind must be task, job or watch" }, 400);
      const entryBody = typeof body.body === "string" ? body.body.trim() : "";
      if (kind !== "watch" && !entryBody) return json({ error: "body is required" }, 400);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (!name) return json({ error: "name is required" }, 400);

      const now = new Date();
      const schedule = parseScheduleInput(body.scheduleKind, body.scheduleValue, now);
      if (typeof schedule === "string") return json({ error: schedule }, 400);
      if (body.dedup !== undefined && (kind !== "watch" || schedule.kind !== "webhook")) {
        return json({ error: "dedup only applies to a webhook watch" }, 400);
      }
      if (body.dedup !== undefined && typeof body.dedup !== "boolean") {
        return json({ error: "dedup must be a boolean" }, 400);
      }

      const preGrants = Array.isArray(body.preGrants)
        ? body.preGrants.map((x) => String(x).trim()).filter(Boolean)
        : [];
      for (const g of preGrants) {
        const problem = preGrantProblem(g);
        if (problem) return json({ error: `preGrant "${g}": ${problem}` }, 400);
      }

      const place = typeof body.place === "string" ? body.place.trim() : SILENT_PLACE;
      if (kind === "task" && place === SILENT_PLACE) {
        return json({ error: "place is required for task entries (only upkeep entries may be silent)" }, 400);
      }
      if (kind === "watch" && place === SILENT_PLACE) {
        return json({ error: "place is required for a watch" }, 400);
      }
      if (place !== SILENT_PLACE && !/^([a-z]+):(.+)$/.test(place)) {
        return json({ error: `Invalid place "${place}" (expected platform:target)` }, 400);
      }
      const role = typeof body.role === "string" && body.role.trim() ? body.role.trim() : undefined;
      const timeoutSeconds =
        typeof body.timeoutSeconds === "number" && body.timeoutSeconds > 0
          ? Math.floor(body.timeoutSeconds)
          : deps.cronTimeoutSeconds;
      const createdToken = schedule.kind === "webhook" ? newWebhookToken() : undefined;

      if (kind === "watch") {
        const w = deps.watch;
        if (!w) return json({ error: "watches are not available in this process" }, 400);
        const criteria = typeof body.criteria === "string" ? body.criteria.trim() : "";
        if (!criteria) return json({ error: "criteria is required for a watch" }, 400);
        if (schedule.kind === "webhook") {
          if (body.gate !== undefined) return json({ error: "a webhook watch has no gate" }, 400);
          const entry = deps.cronStore.add({
            kind: "watch", name, body: "", criteria, schedule, place, preGrants,
            paused: body.paused === true, timeoutSeconds, role: role ?? "smol",
            dedup: typeof body.dedup === "boolean" ? body.dedup : true,
            webhookTokenHash: createdToken!.hash,
            now, timeZone: deps.timeZone,
          });
          deps.scheduler?.()?.nudge();
          return json({ entry: serializeCronEntry(entry, w), token: createdToken!.token });
        }
        const gate = parseGate(body.gate);
        if (typeof gate === "string") return json({ error: gate }, 400);
        const problem = w.validateGate(gate);
        if (problem) return json({ error: problem }, 400);
        const entry = deps.cronStore.add({
          kind: "watch", name, body: "", criteria, gate, schedule, place, preGrants,
          paused: body.paused === true, timeoutSeconds, role: role ?? "smol", now, timeZone: deps.timeZone,
        });
        const gateResult = await w.runGate(entry);
        if (!gateResult.ok) {
          deps.cronStore.remove(entry.id);
          return json({ error: `the gate failed: ${gateResult.error}` }, 400);
        }
        const current = splitItems(gateResult.output, gate.type);
        w.store.markSeen(entry.id, current.map(itemHash), now);
        w.store.reset(entry.id, now);
        deps.scheduler?.()?.nudge();
        return json({ entry: serializeCronEntry(entry, w), seeded: current.length });
      }
      const entry = deps.cronStore.add({
        kind,
        name,
        body: entryBody,
        schedule,
        place,
        preGrants,
        paused: body.paused === true,
        timeoutSeconds,
        ...(role ? { role } : {}),
        ...(createdToken ? { webhookTokenHash: createdToken.hash } : {}),
        now,
        timeZone: deps.timeZone,
      });
      deps.scheduler?.()?.nudge();
      return json({
        entry: serializeCronEntry(entry, deps.watch),
        ...(createdToken ? { token: createdToken.token } : {}),
      });
    }

    if (url.pathname.startsWith("/api/cron/")) {
      const rest = url.pathname.slice("/api/cron/".length);
      if (rest.endsWith("/token") && req.method === "POST") {
        const id = decodeParam(rest.slice(0, -"/token".length));
        if (id === undefined) return json({ error: "Invalid cron entry id encoding" }, 400);
        const existing = deps.cronStore.get(id);
        if (!existing) return json({ error: `Cron entry "${id}" not found` }, 404);
        if (existing.schedule.kind !== "webhook") {
          return json({ error: `Cron entry "${id}" is not a webhook entry` }, 400);
        }
        const { token, hash } = newWebhookToken();
        deps.cronStore.setWebhookToken(id, hash);
        return json({ ok: true, token });
      }
      if (rest.endsWith("/run") && req.method === "POST") {
        const id = decodeParam(rest.slice(0, -"/run".length));
        if (id === undefined) return json({ error: "Invalid cron entry id encoding" }, 400);
        const scheduler = deps.scheduler?.();
        if (!scheduler) return json({ error: "Cron scheduler is disabled" }, 400);
        const res = scheduler.runNow(id);
        if (!res.ok) return json({ error: res.error }, res.status);
        return json({ ok: true, triggerId: res.triggerId });
      }
      if (rest.endsWith("/history") && req.method === "GET") {
        const id = decodeParam(rest.slice(0, -"/history".length));
        if (id === undefined) return json({ error: "Invalid cron entry id encoding" }, 400);
        const triggers = deps.cronStore.history({ entryId: id, limit: 30 }).map((t) => ({
          id: t.id,
          entryId: t.entryId,
          at: t.at.getTime(),
          status: t.status,
          output: t.output,
        }));
        return json({ triggers });
      }
      const id = decodeParam(rest);
      if (id === undefined) return json({ error: "Invalid cron entry id encoding" }, 400);
      const existing = deps.cronStore.get(id);
      if (!existing) return json({ error: `Cron entry "${id}" not found` }, 404);

      if (req.method === "PUT") {
        const body = (await req.json().catch(() => null)) as {
          kind?: unknown;
          name?: unknown;
          scheduleKind?: unknown;
          scheduleValue?: unknown;
          place?: unknown;
          role?: unknown;
          body?: unknown;
          preGrants?: unknown;
          paused?: unknown;
          gate?: unknown;
          criteria?: unknown;
          dedup?: unknown;
        } | null;
        if (!body) return json({ error: "Invalid JSON" }, 400);
        const now = new Date();
        const patch: Partial<Omit<CronEntry, "id" | "createdAt">> = {};
        if (body.kind === "task" || body.kind === "job") {
          if (existing.kind === "watch") return json({ error: "a watch's kind cannot change" }, 400);
          patch.kind = body.kind;
        }
        if (typeof body.name === "string") {
          const n = body.name.trim();
          if (!n) return json({ error: "name cannot be empty" }, 400);
          patch.name = n;
        }
        if (typeof body.body === "string") {
          const b = body.body.trim();
          if (!b && existing.kind !== "watch") return json({ error: "body cannot be empty" }, 400);
          if (existing.kind !== "watch") patch.body = b;
        }
        if (typeof body.criteria === "string") {
          if (existing.kind !== "watch") return json({ error: "only a watch has criteria" }, 400);
          const c = body.criteria.trim();
          if (!c) return json({ error: "criteria cannot be empty" }, 400);
          patch.criteria = c;
        }
        const nextSchedule = body.scheduleKind !== undefined
          ? parseScheduleInput(body.scheduleKind, body.scheduleValue, now)
          : existing.schedule;
        if (typeof nextSchedule === "string") return json({ error: nextSchedule }, 400);
        const wasWebhook = existing.schedule.kind === "webhook";
        const isWebhook = nextSchedule.kind === "webhook";
        let shownToken: string | undefined;
        if (body.scheduleKind !== undefined) {
          patch.schedule = nextSchedule;
          patch.nextAt = nextAfter(nextSchedule, deps.timeZone, now);
          if (!wasWebhook && isWebhook) {
            const created = newWebhookToken();
            patch.webhookTokenHash = created.hash;
            shownToken = created.token;
          } else if (wasWebhook && !isWebhook) {
            patch.webhookTokenHash = undefined;
            patch.dedup = undefined;
          }
        }
        if (body.dedup !== undefined) {
          if (existing.kind !== "watch" || !isWebhook) {
            return json({ error: "dedup only applies to a webhook watch" }, 400);
          }
          if (typeof body.dedup !== "boolean") return json({ error: "dedup must be a boolean" }, 400);
          patch.dedup = body.dedup;
        } else if (!wasWebhook && isWebhook && existing.kind === "watch" && existing.dedup === undefined) {
          patch.dedup = true;
        }
        let reseed: { gate: NonNullable<CronEntry["gate"]>; items: string[] } | undefined;
        if (existing.kind === "watch" && isWebhook) {
          if (body.gate !== undefined) return json({ error: "a webhook watch has no gate" }, 400);
          if (!wasWebhook) patch.gate = undefined;
        } else if (existing.kind === "watch" && wasWebhook && !isWebhook && body.gate === undefined && !existing.gate) {
          return json({ error: "a timed watch needs a gate" }, 400);
        }
        if (body.gate !== undefined) {
          if (existing.kind !== "watch") return json({ error: "only a watch has a gate" }, 400);
          const w = deps.watch;
          if (!w) return json({ error: "watches are not available in this process" }, 400);
          const gate = parseGate(body.gate);
          if (typeof gate === "string") return json({ error: gate }, 400);
          const problem = w.validateGate(gate);
          if (problem) return json({ error: problem }, 400);
          const gateResult = await w.runGate({ ...existing, gate });
          if (!gateResult.ok) return json({ error: `the gate failed: ${gateResult.error}` }, 400);
          patch.gate = gate;
          reseed = { gate, items: splitItems(gateResult.output, gate.type) };
        }
        if (typeof body.place === "string") patch.place = body.place.trim();
        if (typeof body.role === "string") patch.role = body.role.trim() || (existing.kind === "watch" ? "smol" : undefined);
        if (Array.isArray(body.preGrants)) {
          const pre = body.preGrants.map((x) => String(x).trim()).filter(Boolean);
          for (const g of pre) {
            const p = preGrantProblem(g);
            if (p) return json({ error: `preGrant "${g}": ${p}` }, 400);
          }
          patch.preGrants = pre;
        }
        if (typeof body.paused === "boolean") {
          patch.paused = body.paused;
          if (!body.paused && patch.schedule === undefined) {
            patch.nextAt = nextAfter(existing.schedule, deps.timeZone, now);
          }
        }
        const nextKind = patch.kind ?? existing.kind;
        const nextPlace = patch.place ?? existing.place;
        if (nextKind === "task" && !existing.upkeep && nextPlace === SILENT_PLACE) {
          return json({ error: "place is required for task entries (only upkeep entries may be silent)" }, 400);
        }
        if (nextKind === "watch" && nextPlace === SILENT_PLACE) {
          return json({ error: "place is required for a watch" }, 400);
        }
        if (nextPlace !== SILENT_PLACE && !/^([a-z]+):(.+)$/.test(nextPlace)) {
          return json({ error: `Invalid place "${nextPlace}" (expected platform:target)` }, 400);
        }
        deps.cronStore.update(id, patch);
        if (reseed) {
          const w = deps.watch!;
          w.store.markSeen(id, reseed.items.map(itemHash), now);
          w.store.reset(id, now);
        }
        deps.scheduler?.()?.nudge();
        return json({
          entry: serializeCronEntry(deps.cronStore.get(id)!, deps.watch),
          ...(shownToken ? { token: shownToken } : {}),
        });
      }

      if (req.method === "DELETE") {
        deps.cronStore.remove(id);
        deps.scheduler?.()?.nudge();
        return json({ ok: true });
      }
    }

    // --- Memory & Soul ---
    if (url.pathname === "/api/memory" && req.method === "GET") {
      return json(buildMemoryView());
    }

    if (url.pathname === "/api/memory/upkeep/run" && req.method === "POST") {
      const outcome = await deps.runUpkeepNow();
      return json({ ok: true, outcome });
    }

    if (url.pathname === "/api/memory/upkeep/enable" && req.method === "POST") {
      const existing = deps.cronStore.list().find((e) => e.upkeep);
      if (existing) {
        if (existing.paused) {
          deps.cronStore.update(existing.id, {
            paused: false,
            nextAt: nextAfter(existing.schedule, deps.timeZone, new Date()),
          });
        }
      } else {
        deps.metaStore.set(UPKEEP_SEEDED_KEY, "0");
        ensureUpkeepEntry(deps.cronStore, deps.metaStore, {
          now: new Date(),
          timeZone: deps.timeZone,
          timeoutSeconds: deps.cronTimeoutSeconds,
        });
      }
      deps.scheduler?.()?.nudge();
      return json(buildMemoryView());
    }

    if (url.pathname === "/api/memory/notes" && req.method === "GET") {
      const q = url.searchParams.get("q") ?? "";
      const notes = deps.notes
        ? searchNotes(deps.notes.index, q).map((n) => ({
            slug: n.slug,
            title: n.title,
            keywords: n.keywords,
            bytes: n.bytes,
            mtimeMs: n.mtimeMs,
          }))
        : [];
      return json({ notes });
    }

    if (url.pathname.startsWith("/api/memory/notes/")) {
      const slug = decodeParam(url.pathname.slice("/api/memory/notes/".length));
      if (!slug || !SLUG_RE.test(slug)) {
        return json({ error: "Invalid note slug" }, 400);
      }
      if (!deps.notes) {
        return json({ error: "Memory notes are disabled" }, 404);
      }
      const noteView = (noteSlug: string, content: string) => {
        const note = deps.notes!.index.get(noteSlug);
        return {
          slug: noteSlug,
          content,
          links: (note?.links ?? []).map((s) => ({ slug: s, missing: !deps.notes!.index.get(s) })),
          backlinks: deps.notes!.index.backlinks(noteSlug),
        };
      };
      if (req.method === "GET") {
        const note = deps.notes.index.get(slug);
        if (!note) return json({ error: "Note not found" }, 404);
        let content: string;
        try {
          content = readFileSync(note.path, "utf8");
        } catch (e) {
          return json({ error: errMsg(e) }, 500);
        }
        return json(noteView(slug, content));
      }
      if (req.method === "PUT") {
        const body = (await req.json().catch(() => null)) as { content?: unknown } | null;
        if (!body || typeof body.content !== "string") {
          return json({ error: "content string is required" }, 400);
        }
        const reason = validateNote(slug, body.content, deps.notes.noteBytes);
        if (reason) return json({ error: reason }, 400);
        const targetPath = join(deps.notes.dir, `${slug}.md`);
        try {
          const st = statSync(targetPath);
          if (!st.isFile()) return json({ error: `${targetPath} is not a file` }, 400);
          accessSync(targetPath, constants.R_OK);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
            return json({ error: `${targetPath} is unreadable: ${errMsg(e)}` }, 400);
          }
        }
        mkdirSync(deps.notes.dir, { recursive: true });
        const tmp = `${targetPath}.tmp`;
        writeFileSync(tmp, body.content, "utf8");
        renameSync(tmp, targetPath);
        return json(noteView(slug, body.content));
      }
      if (req.method === "DELETE") {
        const note = deps.notes.index.get(slug);
        if (!note) return json({ error: "Note not found" }, 404);
        try {
          unlinkSync(note.path);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return json({ error: "Note not found" }, 404);
          return json({ error: errMsg(e) }, 500);
        }
        return new Response(null, { status: 204 });
      }
    }

    if (url.pathname.startsWith("/api/memory/") && req.method === "PUT") {
      const name = url.pathname.slice("/api/memory/".length);
      const body = (await req.json().catch(() => null)) as { content?: unknown } | null;
      if (!body || typeof body.content !== "string") {
        return json({ error: "content string is required" }, 400);
      }
      let targetPath: string;
      if (name === "memory" || name === "user") {
        const check = fits(name as MemoryName, body.content, deps.memLimits);
        if (!check.ok) return json({ error: check.why }, 400);
        targetPath = deps.memPaths[name];
      } else if (name === "soul") {
        const bytes = Buffer.byteLength(body.content, "utf8");
        if (bytes > SOUL_MAX_BYTES) {
          return json({ error: `SOUL.md is ${bytes} bytes; limit is ${SOUL_MAX_BYTES} bytes` }, 400);
        }
        targetPath = soulPath(deps.agentDir);
      } else {
        return json({ error: `Unknown file: ${name}` }, 404);
      }

      // Refuse overwriting an existing unreadable file (e.g. chmod 000 or non-file).
      try {
        const st = statSync(targetPath);
        if (!st.isFile()) return json({ error: `${targetPath} is not a file` }, 400);
        accessSync(targetPath, constants.R_OK);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
          return json({ error: `${targetPath} is unreadable: ${errMsg(e)}` }, 400);
        }
      }

      mkdirSync(dirname(targetPath), { recursive: true });
      const tmp = `${targetPath}.tmp`;
      writeFileSync(tmp, body.content, "utf8");
      renameSync(tmp, targetPath);
      const applied = deps.onOwnerEdit?.() ?? 0;
      return json({ ...buildMemoryView(), applied });
    }

    // --- Approval & rules.toml ---
    if (url.pathname === "/api/approval" && req.method === "PUT") {
      const body = (await req.json().catch(() => null)) as { mode?: unknown; policy?: unknown } | null;
      if (!body || (body.mode !== "ask" && body.mode !== "auto")) {
        return json({ error: "mode must be ask or auto" }, 400);
      }
      const policy = typeof body.policy === "string" ? body.policy : "";
      const res = await deps.updateApprovalConfig(body.mode, policy);
      if (!res.ok) return json({ error: res.error }, 400);
      return json(res.data);
    }

    if ((url.pathname === "/api/approval/rules" || url.pathname.startsWith("/api/approval/rules/")) && req.method === "DELETE") {
      if (!deps.ruleFile) return json({ error: "rules.toml unavailable" }, 400);
      let rule: string | undefined;
      if (url.pathname.startsWith("/api/approval/rules/")) {
        const raw = url.pathname.slice("/api/approval/rules/".length);
        try {
          rule = decodeURIComponent(raw);
        } catch {
          return json({ error: "Invalid rule encoding" }, 400);
        }
      } else {
        const body = (await req.json().catch(() => null)) as { rule?: unknown } | null;
        if (body && typeof body.rule === "string") rule = body.rule;
      }
      if (!rule) return json({ error: "Rule is required" }, 400);
      if (!deps.ruleFile.removeAllow(rule)) {
        return json({ error: "Rule not found" }, 404);
      }
      return json({ ok: true, savedRules: deps.ruleFile.rawRules() });
    }

    return undefined;
  };
}
