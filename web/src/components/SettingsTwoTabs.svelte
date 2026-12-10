<script lang="ts">
  import { onDestroy } from "svelte";
  import Icon from "./Icon.svelte";
  import Modal from "./Modal.svelte";
  import { apiDelete, apiGet, apiPost, apiPut } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import type { InstallJobState } from "../../../src/web/settings2.ts";
  import type { SettingsSnapshot } from "../../../src/web/settings.ts";

  let {
    tab,
    snapshot,
    onReload,
    onSaved,
    onError,
  }: {
    tab: "mcp" | "skills" | "cron" | "memory" | "approval";
    snapshot: SettingsSnapshot;
    onReload: () => Promise<void>;
    onSaved: (msg?: string) => void;
    onError: (msg: string) => void;
  } = $props();

  interface McpServerView {
    name: string;
    command?: string;
    args?: string[];
    url?: string;
    exposure?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
  }

  interface SkillView {
    name: string;
    dir: string;
  }

  type CronGateView =
    | { type: "mcp"; server: string; tool: string; args: Record<string, unknown> }
    | { type: "script"; script: string };

  interface CronEntryView {
    id: string;
    kind: "task" | "job" | "watch";
    /** What the owner named it; null for an entry made without a name. */
    name: string | null;
    /** The name, or the body's first line when it has none. */
    label: string;
    body: string;
    schedule: { kind: "cron"; expr: string } | { kind: "once"; at: number } | { kind: "webhook" };
    place: string;
    preGrants: string[];
    paused: boolean;
    nextAt: number | null;
    role?: string;
    upkeep?: boolean;
    gate?: CronGateView;
    criteria?: string;
    dedup?: boolean;
    watch?: {
      lastCheckAt: number | null;
      lastNoticeAt: number | null;
      gateOk: boolean | null;
      gateError: string | null;
    };
  }

  interface CronTriggerView {
    id: string;
    at: number;
    status: string;
    output: string;
  }

  interface MemoryFileView {
    content: string;
    bytes: number;
    maxBytes: number;
    overLimit?: boolean;
    error?: string;
  }

  interface MemoryNoteSummary {
    slug: string;
    title: string;
    keywords: string[];
    bytes: number;
    mtimeMs: number;
  }

  interface MemoryNoteDetail {
    slug: string;
    content: string;
    links: { slug: string; missing: boolean }[];
    backlinks: string[];
  }

  interface MemoryDataView {
    files: {
      memory: MemoryFileView;
      user: MemoryFileView;
      soul: MemoryFileView;
    };
    noteMaxBytes?: number;
    upkeep: {
      entry: CronEntryView | null;
      lastTrigger: CronTriggerView | null;
    };
  }

  let busy = $state(false);
  let loadedFor = $state<string | null>(null);

  // Install pipeline shared by MCP & Skills tabs
  let installReq = $state("");
  let installJob = $state<InstallJobState | null>(null);
  let installAnswer = $state("");
  let installTimer: ReturnType<typeof setInterval> | undefined;

  // MCP state
  let mcpServers = $state<McpServerView[]>([]);
  let mcpErrors = $state<string[]>([]);
  /** What the last MCP save wants the owner to check (rules naming a renamed server); stays until the next save. */
  let mcpWarnings = $state<string[]>([]);
  let mcpDialogOpen = $state(false);
  let mcpDialogError = $state<string | null>(null);
  let mcpForm = $state({
    name: "",
    transport: "stdio" as "stdio" | "http",
    command: "",
    args: "",
    url: "",
    exposure: "deferred",
    envVars: "",
    headers: "",
    secrets: "",
    replace: false,
    previousName: "",
  });

  // Skills state
  let skills = $state<SkillView[]>([]);

  // Cron state
  let cronEntries = $state<CronEntryView[]>([]);
  let cronHistoryOpen = $state<Record<string, boolean>>({});
  let cronHistories = $state<Record<string, CronTriggerView[]>>({});
  /** The add/edit form is a dialog; it is open while this is true. */
  let cronDialogOpen = $state(false);
  let revealedToken = $state<{ entryId: string; token: string } | null>(null);
  /** Where cron output can go, from /api/places: home channels first, then places sessions lived in. */
  let places = $state<{ id: string; title: string; home: boolean }[]>([]);
  /** The owner chose to type a place id the picker does not list. */
  let customPlace = $state(false);
  const CUSTOM_PLACE = "__custom";
  const platformOf = (id: string) => id.slice(0, Math.max(0, id.indexOf(":")));
  const placeGroups = $derived.by(() => {
    const groups = new Map<string, { id: string; title: string; home: boolean }[]>();
    for (const p of places) {
      const g = groups.get(platformOf(p.id)) ?? [];
      g.push(p);
      groups.set(platformOf(p.id), g);
    }
    return [...groups.entries()];
  });
  function onPlaceChange(value: string): void {
    customPlace = value === CUSTOM_PLACE;
    if (!customPlace) cronForm.place = value;
  }
  let tokenCopied = $state(false);
  let cronForm = $state({
    editId: "",
    name: "",
    kind: "task" as "task" | "job" | "watch",
    scheduleKind: "cron" as "cron" | "once" | "webhook",
    scheduleValue: "0 9 * * *",
    place: "web:web",
    role: "",
    body: "",
    preGrantsText: "",
    gateType: "mcp" as "mcp" | "script",
    gateServer: "",
    gateTool: "",
    gateArgs: "{}",
    gateScript: "",
    criteria: "",
    dedup: true,
  });

  // Memory state
  let memoryData = $state<MemoryDataView | null>(null);
  let memDraft = $state({ memory: "", user: "", soul: "" });
  let upkeepRunning = $state(false);
  let notesList = $state<MemoryNoteSummary[]>([]);
  let noteQuery = $state("");
  let activeNote = $state<MemoryNoteDetail | null>(null);
  let noteDraft = $state("");
  let noteIsNew = $state(false);
  let newNoteOpen = $state(false);
  let newNoteSlug = $state("");

  // Approval state
  let apMode = $state<"ask" | "auto">("ask");
  let apPolicy = $state("");
  let savedAllowRules = $state<string[]>([]);

  const encoder = new TextEncoder();
  const utf8Bytes = (s: string) => encoder.encode(s).length;

  $effect(() => {
    apMode = snapshot.approval.mode;
    apPolicy = snapshot.approval.policy;
    savedAllowRules = [...(snapshot.approval.savedRules?.allow ?? [])];
  });

  $effect(() => {
    const t = tab;
    if (loadedFor === t) return;
    loadedFor = t;
    if (t === "mcp") void loadMcp();
    else if (t === "skills") void loadSkills();
    else if (t === "cron") { void loadCron(); void loadMcp(); }
    else if (t === "memory") void loadMemory();
  });

  async function loadMcp(): Promise<void> {
    try {
      const res = await apiGet<{ servers: McpServerView[]; errors: string[] }>("/api/mcp");
      mcpServers = res.servers;
      mcpErrors = res.errors;
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function loadSkills(): Promise<void> {
    try {
      const res = await apiGet<{ skills: SkillView[] }>("/api/skills");
      skills = res.skills;
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function loadCron(): Promise<void> {
    try {
      const [res, placesRes] = await Promise.all([
        apiGet<{ entries: CronEntryView[] }>("/api/cron"),
        apiGet<{ places: { id: string; title: string; home: boolean }[] }>("/api/places"),
      ]);
      cronEntries = res.entries;
      places = placesRes.places;
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function loadMemory(): Promise<void> {
    try {
      const [res, notesRes] = await Promise.all([
        apiGet<MemoryDataView>("/api/memory"),
        apiGet<{ notes: MemoryNoteSummary[] }>(`/api/memory/notes?q=${encodeURIComponent(noteQuery)}`),
      ]);
      memoryData = res;
      memDraft = {
        memory: res.files.memory.content,
        user: res.files.user.content,
        soul: res.files.soul.content,
      };
      notesList = notesRes.notes;
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function loadNotes(): Promise<void> {
    try {
      const res = await apiGet<{ notes: MemoryNoteSummary[] }>(`/api/memory/notes?q=${encodeURIComponent(noteQuery)}`);
      notesList = res.notes;
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function openNote(slug: string): Promise<void> {
    onError("");
    try {
      const detail = await apiGet<MemoryNoteDetail>(`/api/memory/notes/${encodeURIComponent(slug)}`);
      activeNote = detail;
      noteDraft = detail.content;
      noteIsNew = false;
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  function startNewNote(): void {
    const slug = newNoteSlug.trim();
    if (!slug) return;
    onError("");
    activeNote = { slug, content: "", links: [], backlinks: [] };
    noteDraft = `---\nkeywords: [${slug}]\n---\n# ${slug}\n\n`;
    noteIsNew = true;
    newNoteOpen = false;
    newNoteSlug = "";
  }

  async function saveNote(): Promise<void> {
    if (!activeNote) return;
    busy = true;
    onError("");
    try {
      const saved = await apiPut<MemoryNoteDetail>(`/api/memory/notes/${encodeURIComponent(activeNote.slug)}`, {
        content: noteDraft,
      });
      activeNote = saved;
      noteDraft = saved.content;
      noteIsNew = false;
      await loadNotes();
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function deleteNote(): Promise<void> {
    if (!activeNote) return;
    if (noteIsNew) {
      activeNote = null;
      noteDraft = "";
      noteIsNew = false;
      return;
    }
    if (!confirm(i18n.t("app.settings.memory.deleteNoteConfirm", { slug: activeNote.slug }))) return;
    busy = true;
    onError("");
    try {
      await apiDelete(`/api/memory/notes/${encodeURIComponent(activeNote.slug)}`);
      activeNote = null;
      noteDraft = "";
      await loadNotes();
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  function parseKvLines(text: string, sep: "=" | ":"): Record<string, string> {
    const out: Record<string, string> = {};
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      const idx = line.indexOf(sep);
      if (idx <= 0) continue;
      out[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
    return out;
  }

  async function submitMcp(): Promise<void> {
    busy = true;
    mcpDialogError = null;
    try {
      const envObj = parseKvLines(mcpForm.envVars, "=");
      const hdrObj = parseKvLines(mcpForm.headers, ":");
      const secObj = parseKvLines(mcpForm.secrets, "=");
      const args = mcpForm.args.trim() ? mcpForm.args.trim().split(/\s+/) : [];
      const res = await apiPost<{ servers: McpServerView[]; errors: string[]; warnings?: string[] }>("/api/mcp", {
        name: mcpForm.name.trim(),
        transport: mcpForm.transport,
        exposure: mcpForm.exposure,
        command: mcpForm.command.trim(),
        args,
        url: mcpForm.url.trim(),
        ...(Object.keys(envObj).length ? { env: envObj } : {}),
        ...(Object.keys(hdrObj).length ? { headers: hdrObj } : {}),
        ...(Object.keys(secObj).length ? { secrets: secObj } : {}),
        replace: mcpForm.replace,
        ...(mcpForm.replace && mcpForm.previousName ? { previousName: mcpForm.previousName } : {}),
      });
      mcpServers = res.servers;
      mcpErrors = res.errors;
      mcpForm = {
        name: "",
        transport: "stdio",
        command: "",
        args: "",
        url: "",
        exposure: "deferred",
        envVars: "",
        headers: "",
        secrets: "",
        replace: false,
        previousName: "",
      };
      mcpWarnings = res.warnings ?? [];
      mcpDialogOpen = false;
      onSaved();
    } catch (e) {
      mcpDialogError = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      busy = false;
    }
  }

  function newMcp(): void {
    mcpForm = {
      name: "",
      transport: "stdio",
      command: "",
      args: "",
      url: "",
      exposure: "deferred",
      envVars: "",
      headers: "",
      secrets: "",
      replace: false,
      previousName: "",
    };
    mcpDialogError = null;
    mcpDialogOpen = true;
  }

  function editMcp(s: McpServerView): void {
    mcpForm = {
      name: s.name,
      transport: s.url ? "http" : "stdio",
      command: s.command ?? "",
      args: (s.args ?? []).join(" "),
      url: s.url ?? "",
      exposure: s.exposure ?? "deferred",
      envVars: Object.entries(s.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"),
      headers: Object.entries(s.headers ?? {}).map(([k, v]) => `${k}: ${v}`).join("\n"),
      secrets: "",
      replace: true,
      previousName: s.name,
    };
    mcpDialogError = null;
    mcpDialogOpen = true;
  }

  async function deleteMcp(name: string): Promise<void> {
    busy = true;
    try {
      const res = await apiDelete<{ servers: McpServerView[]; errors: string[] }>(`/api/mcp/${encodeURIComponent(name)}`);
      mcpServers = res.servers;
      mcpErrors = res.errors;
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function deleteSkill(name: string): Promise<void> {
    busy = true;
    try {
      const res = await apiDelete<{ skills: SkillView[] }>(`/api/skills/${encodeURIComponent(name)}`);
      skills = res.skills;
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function startInstall(): Promise<void> {
    if (!installReq.trim()) return;
    onError("");
    installAnswer = "";
    try {
      installJob = await apiPost<InstallJobState>("/api/install/start", { request: installReq.trim() });
      if (installTimer) clearInterval(installTimer);
      installTimer = setInterval(() => {
        if (!installJob) return;
        void apiGet<InstallJobState>(`/api/install/${encodeURIComponent(installJob.id)}`).then((s) => {
          installJob = s;
          if (s.status === "done" || s.status === "error") {
            if (installTimer) clearInterval(installTimer);
            installTimer = undefined;
            if (s.installed) {
              installReq = "";
              void loadMcp();
              void loadSkills();
            }
          }
        });
      }, 450);
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function answerInstall(payload: { confirm?: boolean; value?: string; cancel?: boolean }): Promise<void> {
    if (!installJob?.pendingPrompt) return;
    const res = await apiPost<{ state: InstallJobState }>(
      `/api/install/${encodeURIComponent(installJob.id)}/answer`,
      { promptId: installJob.pendingPrompt.promptId, ...payload },
    );
    installAnswer = "";
    installJob = res.state;
  }

  async function applyLiveRefresh(): Promise<void> {
    busy = true;
    try {
      const res = await apiPost<{ message: string }>("/api/refresh");
      onSaved(res.message);
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function submitCron(): Promise<void> {
    busy = true;
    onError("");
    try {
      const preGrants = cronForm.preGrantsText.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const isWebhookWatch = cronForm.kind === "watch" && cronForm.scheduleKind === "webhook";
      let gate: CronGateView | undefined;
      if (cronForm.kind === "watch" && !isWebhookWatch) {
        if (cronForm.gateType === "mcp") {
          let args: Record<string, unknown>;
          try {
            args = JSON.parse(cronForm.gateArgs.trim() || "{}") as Record<string, unknown>;
          } catch {
            onError(i18n.t("app.settings.cron.gateArgsInvalid"));
            return;
          }
          gate = { type: "mcp", server: cronForm.gateServer, tool: cronForm.gateTool.trim(), args };
        } else {
          gate = { type: "script", script: cronForm.gateScript.trim() };
        }
      }
      const payload = {
        name: cronForm.name.trim(),
        kind: cronForm.kind,
        scheduleKind: cronForm.scheduleKind,
        scheduleValue: cronForm.scheduleKind === "webhook" ? "" : cronForm.scheduleValue.trim(),
        place: cronForm.place.trim(),
        role: cronForm.role.trim(),
        body: cronForm.kind === "watch" ? "" : cronForm.body.trim(),
        preGrants: cronForm.kind === "watch" ? [] : preGrants,
        ...(gate ? { gate } : {}),
        ...(cronForm.kind === "watch" ? { criteria: cronForm.criteria.trim() } : {}),
        ...(isWebhookWatch ? { dedup: cronForm.dedup } : {}),
      };
      const res = cronForm.editId
        ? await apiPut<{ entry: CronEntryView; token?: string }>(`/api/cron/${encodeURIComponent(cronForm.editId)}`, payload)
        : await apiPost<{ entry: CronEntryView; token?: string }>("/api/cron", payload);
      if (res.token) {
        revealedToken = { entryId: res.entry.id, token: res.token };
        tokenCopied = false;
      }
      cronDialogOpen = false;
      await loadCron();
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function resetCronToken(id: string): Promise<void> {
    try {
      const res = await apiPost<{ ok: boolean; token: string }>(`/api/cron/${encodeURIComponent(id)}/token`);
      revealedToken = { entryId: id, token: res.token };
      tokenCopied = false;
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function copyWebhookToken(token: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(token);
      tokenCopied = true;
    } catch { /* clipboard unavailable */ }
  }

  async function toggleCronPause(entry: CronEntryView): Promise<void> {
    await apiPut(`/api/cron/${encodeURIComponent(entry.id)}`, { paused: !entry.paused });
    await loadCron();
  }

  async function runCronNow(id: string): Promise<void> {
    try {
      await apiPost(`/api/cron/${encodeURIComponent(id)}/run`);
      cronHistoryOpen[id] = true;
      await fetchCronHistory(id);
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  async function deleteCron(id: string): Promise<void> {
    await apiDelete(`/api/cron/${encodeURIComponent(id)}`);
    await loadCron();
    onSaved();
  }

  async function fetchCronHistory(id: string): Promise<void> {
    const res = await apiGet<{ triggers: CronTriggerView[] }>(`/api/cron/${encodeURIComponent(id)}/history`);
    cronHistories = { ...cronHistories, [id]: res.triggers };
  }

  async function toggleCronHistory(id: string): Promise<void> {
    const next = !cronHistoryOpen[id];
    cronHistoryOpen = { ...cronHistoryOpen, [id]: next };
    if (next) await fetchCronHistory(id);
  }

  function newCron(): void {
    customPlace = false;
    cronForm = {
      editId: "",
      name: "",
      kind: "task",
      scheduleKind: "cron",
      scheduleValue: "0 9 * * *",
      place: "web:web",
      role: "",
      body: "",
      preGrantsText: "",
      gateType: "mcp",
      gateServer: "",
      gateTool: "",
      gateArgs: "{}",
      gateScript: "",
      criteria: "",
      dedup: true,
    };
    cronDialogOpen = true;
  }

  function closeCronDialog(): void {
    cronDialogOpen = false;
  }

  function editCron(e: CronEntryView): void {
    cronForm = {
      editId: e.id,
      name: e.name ?? "",
      kind: e.kind,
      scheduleKind: e.schedule.kind,
      scheduleValue:
        e.schedule.kind === "cron"
          ? e.schedule.expr
          : e.schedule.kind === "once"
            ? new Date(e.schedule.at).toISOString()
            : "",
      place: e.place,
      role: e.role ?? "",
      body: e.body,
      preGrantsText: e.preGrants.join("\n"),
      gateType: e.gate?.type === "script" ? "script" : "mcp",
      gateServer: e.gate?.type === "mcp" ? e.gate.server : "",
      gateTool: e.gate?.type === "mcp" ? e.gate.tool : "",
      gateArgs: e.gate?.type === "mcp" ? JSON.stringify(e.gate.args, null, 2) : "{}",
      gateScript: e.gate?.type === "script" ? e.gate.script : "",
      criteria: e.criteria ?? "",
      dedup: e.dedup ?? true,
    };
    // An entry whose place the picker does not list (a channel no session has used) is shown as typed.
    customPlace = e.place !== "" && !places.some((p) => p.id === e.place);
    cronDialogOpen = true;
  }

  function gateLabel(e: CronEntryView): string {
    if (e.schedule.kind === "webhook") return i18n.t("app.settings.cron.webhook");
    if (!e.gate) return i18n.t("app.settings.cron.noGate");
    return e.gate.type === "mcp" ? `mcp ${e.gate.server}.${e.gate.tool}` : `${i18n.t("app.settings.cron.script")} ${e.gate.script}`;
  }

  function cronSaveDisabled(): boolean {
    if (busy || !cronForm.name.trim()) return true;
    if (cronForm.kind !== "watch") return !cronForm.body.trim();
    if (!cronForm.criteria.trim()) return true;
    if (cronForm.scheduleKind === "webhook") return false;
    return cronForm.gateType === "mcp" ? !cronForm.gateServer || !cronForm.gateTool.trim() : !cronForm.gateScript.trim();
  }

  async function saveMemoryFile(name: "memory" | "user" | "soul"): Promise<void> {
    busy = true;
    onError("");
    try {
      memoryData = await apiPut<MemoryDataView>(`/api/memory/${name}`, { content: memDraft[name] });
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function runUpkeepNow(): Promise<void> {
    upkeepRunning = true;
    onError("");
    try {
      await apiPost("/api/memory/upkeep/run");
      await loadMemory();
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      upkeepRunning = false;
    }
  }

  async function enableUpkeep(): Promise<void> {
    memoryData = await apiPost<MemoryDataView>("/api/memory/upkeep/enable");
    onSaved();
  }

  async function saveApproval(): Promise<void> {
    busy = true;
    onError("");
    try {
      await apiPut("/api/approval", { mode: apMode, policy: apPolicy });
      await onReload();
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    } finally {
      busy = false;
    }
  }

  async function deleteAllowRule(rule: string): Promise<void> {
    try {
      const res = await apiDelete<{ savedRules: { allow: string[] } }>(`/api/approval/rules/${encodeURIComponent(rule)}`);
      savedAllowRules = res.savedRules.allow;
      onSaved();
    } catch (e) {
      onError(e instanceof Error ? e.message : i18n.t("app.common.error"));
    }
  }

  onDestroy(() => {
    if (installTimer) clearInterval(installTimer);
  });
</script>

<svelte:window onkeydown={(e) => { if (cronDialogOpen && e.key === "Escape") closeCronDialog(); }} />

{#if tab === "mcp" || tab === "skills"}
  <section class="card section-card">
    <div class="row-between">
      <h2>{i18n.t("app.settings.install.title")}</h2>
      <button type="button" class="btn btn-sm" disabled={busy} onclick={applyLiveRefresh}>
        <Icon name="refresh" size={15} />
        <span>{i18n.t(`app.settings.${tab}.applyLive`)}</span>
      </button>
    </div>

    <form
      class="install-bar"
      onsubmit={(e) => {
        e.preventDefault();
        void startInstall();
      }}
    >
      <input
        class="input mono"
        placeholder={i18n.t("app.settings.install.placeholder")}
        bind:value={installReq}
      />
      <button type="submit" class="btn btn-primary" disabled={!installReq.trim() || installJob?.status === "running"}>
        {i18n.t("app.settings.install.run")}
      </button>
    </form>

    {#if installJob}
      <div class="install-box">
        {#if installJob.status === "running"}
          <p class="muted">{i18n.t("app.settings.install.running")}</p>
        {:else if installJob.pendingPrompt}
          {@const pr = installJob.pendingPrompt}
          {#if pr.kind === "confirm"}
            <div class="prompt-title">{i18n.t("app.settings.install.confirmRisks")}</div>
            <pre class="prompt-pre mono">{pr.message}</pre>
            <div class="btn-row">
              <button type="button" class="btn btn-primary btn-sm" onclick={() => answerInstall({ confirm: true })}>
                {i18n.t("app.settings.install.confirmYes")}
              </button>
              <button type="button" class="btn btn-sm" onclick={() => answerInstall({ confirm: false })}>
                {i18n.t("app.settings.install.confirmNo")}
              </button>
            </div>
          {:else}
            <div class="prompt-title">{i18n.t("app.chat.secret.title")}: <span class="mono">{pr.message}</span></div>
            <form
              class="install-bar"
              onsubmit={(e) => {
                e.preventDefault();
                void answerInstall({ value: installAnswer });
              }}
            >
              <input type="password" class="input mono" bind:value={installAnswer} autocomplete="off" />
              <button type="submit" class="btn btn-primary btn-sm">{i18n.t("app.chat.secret.submit")}</button>
              <button type="button" class="btn btn-sm" onclick={() => answerInstall({ cancel: true })}>
                {i18n.t("app.common.cancel")}
              </button>
            </form>
          {/if}
        {:else if installJob.text}
          <div class:alert-error={installJob.status === "error"} class:alert-ok={installJob.status === "done"} class="alert">
            {installJob.text}
          </div>
        {/if}
      </div>
    {/if}
  </section>
{/if}

{#if tab === "mcp"}
  <section class="card section-card">
    <h2>{i18n.t("app.settings.mcp.title")}</h2>
    {#each mcpErrors as err}
      <div class="alert alert-error">{err}</div>
    {/each}
    {#each mcpWarnings as warning}
      <div class="alert alert-warning">{warning}</div>
    {/each}
    {#if mcpServers.length === 0}
      <p class="muted">{i18n.t("app.common.none")}</p>
    {:else}
      <div class="item-list">
        {#each mcpServers as s (s.name)}
          <div class="item-row">
            <div>
              <strong class="mono">{s.name}</strong>
              <span class="pill mono">{i18n.t(`app.settings.mcp.exposureBadge${(s.exposure ?? "deferred")[0]!.toUpperCase()}${(s.exposure ?? "deferred").slice(1)}`)}</span>
              <div class="muted mono sub">
                {s.url ? s.url : `${s.command ?? ""} ${(s.args ?? []).join(" ")}`.trim()}
              </div>
            </div>
            <div class="btn-row">
              <button type="button" class="btn btn-sm" onclick={() => editMcp(s)}>{i18n.t("app.common.edit")}</button>
              <button type="button" class="btn btn-sm" onclick={() => deleteMcp(s.name)}>{i18n.t("app.common.delete")}</button>
            </div>
          </div>
        {/each}
      </div>
    {/if}

    <div>
      <button type="button" class="btn" disabled={busy} onclick={newMcp}>
        <Icon name="add" size={16} />
        <span>{i18n.t("app.settings.mcp.add")}</span>
      </button>
    </div>
  </section>
  {#if mcpDialogOpen}
    <Modal title={i18n.t("app.settings.mcp.manualTitle")} onClose={() => (mcpDialogOpen = false)}>
      {#if mcpDialogError}
        <div class="alert alert-error">{mcpDialogError}</div>
      {/if}
      <div class="form-grid">
        <div class="field">
          <label for="m-name">{i18n.t("app.settings.mcp.name")}</label>
          <input id="m-name" class="input mono" bind:value={mcpForm.name} placeholder="github" />
        </div>
        <div class="field">
          <label for="m-tr">{i18n.t("app.settings.mcp.transport")}</label>
          <select id="m-tr" class="input" bind:value={mcpForm.transport}>
            <option value="stdio">{i18n.t("app.settings.mcp.stdio")}</option>
            <option value="http">{i18n.t("app.settings.mcp.http")}</option>
          </select>
        </div>
        <div class="field">
          <label for="m-exp">{i18n.t("app.settings.mcp.exposure")}</label>
          <select id="m-exp" class="input" bind:value={mcpForm.exposure}>
            <option value="deferred">{i18n.t("app.settings.mcp.exposureDeferred")}</option>
            <option value="direct">{i18n.t("app.settings.mcp.exposureDirect")}</option>
            <option value="codemode">{i18n.t("app.settings.mcp.exposureCodemode")}</option>
            <option value="hidden">{i18n.t("app.settings.mcp.exposureHidden")}</option>
          </select>
        </div>

        {#if mcpForm.transport === "stdio"}
          <div class="field">
            <label for="m-cmd">{i18n.t("app.settings.mcp.command")}</label>
            <input id="m-cmd" class="input mono" bind:value={mcpForm.command} placeholder="npx" />
          </div>
          <div class="field span-2">
            <label for="m-args">{i18n.t("app.settings.mcp.args")}</label>
            <input id="m-args" class="input mono" bind:value={mcpForm.args} placeholder="-y @modelcontextprotocol/server-filesystem /path" />
          </div>
          <div class="field span-2">
            <label for="m-env">{i18n.t("app.settings.mcp.envVars")}</label>
            <textarea id="m-env" rows={2} class="input mono" bind:value={mcpForm.envVars}></textarea>
          </div>
        {:else}
          <div class="field span-2">
            <label for="m-url">{i18n.t("app.settings.mcp.url")}</label>
            <input id="m-url" class="input mono" bind:value={mcpForm.url} placeholder="https://mcp.example.com/sse" />
          </div>
          <div class="field span-2">
            <label for="m-hdr">{i18n.t("app.settings.mcp.headers")}</label>
            <textarea id="m-hdr" rows={2} class="input mono" bind:value={mcpForm.headers}></textarea>
          </div>
        {/if}

        <div class="field span-2">
          <label for="m-sec">{i18n.t("app.settings.mcp.secretsTitle")}</label>
          <textarea id="m-sec" rows={2} class="input mono" bind:value={mcpForm.secrets} placeholder="KEY=secret_value"></textarea>
        </div>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" onclick={() => (mcpDialogOpen = false)}>{i18n.t("app.common.cancel")}</button>
        <button type="button" class="btn btn-primary" disabled={busy || !mcpForm.name.trim()} onclick={submitMcp}>
          {i18n.t("app.common.save")}
        </button>
      </div>
    </Modal>
  {/if}

{:else if tab === "skills"}
  <section class="card section-card">
    <h2>{i18n.t("app.settings.skills.title")}</h2>
    {#if skills.length === 0}
      <p class="muted">{i18n.t("app.settings.skills.empty")}</p>
    {:else}
      <div class="item-list">
        {#each skills as sk (sk.name)}
          <div class="item-row">
            <div>
              <strong class="mono">{sk.name}</strong>
              <div class="muted mono sub">{sk.dir}</div>
            </div>
            <button type="button" class="btn btn-sm" disabled={busy} onclick={() => deleteSkill(sk.name)}>
              {i18n.t("app.common.delete")}
            </button>
          </div>
        {/each}
      </div>
    {/if}
  </section>
{:else if tab === "cron"}
  <section class="card section-card">
    <div class="row-between">
      <h2>{i18n.t("app.settings.cron.title")}</h2>
      <button type="button" class="btn btn-sm btn-primary" onclick={newCron}>
        <Icon name="add" size={15} />
        <span>{i18n.t("app.settings.cron.newEntry")}</span>
      </button>
    </div>
    {#if revealedToken}
      <div class="install-box">
        <div class="row-between">
          <strong>{i18n.t("app.settings.cron.tokenOnceTitle")}</strong>
          <button type="button" class="btn btn-sm" aria-label={i18n.t("app.common.close")} onclick={() => { revealedToken = null; }}>
            <Icon name="close" size={14} />
          </button>
        </div>
        <div class="muted sub">{i18n.t("app.settings.cron.tokenOnceHint")}</div>
        <div class="mono sub">POST /hook/{revealedToken.entryId}</div>
        <div class="btn-row">
          <code class="mono">{revealedToken.token}</code>
          <button type="button" class="btn btn-sm" onclick={() => copyWebhookToken(revealedToken!.token)}>
            <Icon name={tokenCopied ? "check" : "copy"} size={14} />
            <span>{tokenCopied ? i18n.t("app.settings.cron.tokenCopied") : i18n.t("app.common.copy")}</span>
          </button>
        </div>
      </div>
    {/if}
    {#if cronEntries.length === 0}
      <p class="muted">{i18n.t("app.common.none")}</p>
    {:else}
      <div class="item-list">
        {#each cronEntries as entry (entry.id)}
          <div class="cron-card">
            <div class="item-row">
              <div>
                <div class="btn-row">
                  <strong>{entry.label}</strong>
                  <span class="mono muted">{i18n.t(`app.settings.cron.kind${entry.kind === "task" ? "Task" : entry.kind === "job" ? "Job" : "Watch"}`)}</span>
                  {#if entry.paused}
                    <span class="pill warn">{i18n.t("app.settings.cron.pause")}</span>
                  {/if}
                  <span class="mono muted">
                    {entry.schedule.kind === "cron"
                      ? entry.schedule.expr
                      : entry.schedule.kind === "webhook"
                        ? `${i18n.t("app.settings.cron.onWebhook")} · /hook/${entry.id}`
                        : new Date(entry.schedule.at).toLocaleString()}
                  </span>
                </div>
                {#if entry.kind === "watch"}
                  <div class="cron-body muted" title={entry.criteria ?? ""}>
                    {gateLabel(entry)} · {entry.criteria ?? ""}
                  </div>
                  <div class="muted mono sub">
                    {entry.place}{entry.role ? ` · @${entry.role}` : ""}{entry.nextAt ? ` · ${i18n.t("app.settings.cron.nextRun")} ${new Date(entry.nextAt).toLocaleString()}` : ""}
                    {entry.watch?.lastCheckAt ? ` · ${i18n.t("app.settings.cron.lastCheck")} ${new Date(entry.watch.lastCheckAt).toLocaleString()}` : ""}
                    {entry.watch?.lastNoticeAt ? ` · ${i18n.t("app.settings.cron.lastNotice")} ${new Date(entry.watch.lastNoticeAt).toLocaleString()}` : ""}
                  </div>
                  {#if entry.watch && entry.watch.gateOk === false}
                    <div class="muted mono sub warn-text">{i18n.t("app.settings.cron.gateFailed")}: {entry.watch.gateError ?? ""}</div>
                  {:else if entry.watch?.gateOk === true}
                    <div class="muted mono sub">{i18n.t("app.settings.cron.gateOk")}</div>
                  {/if}
                {:else}
                  <div class="cron-body muted" title={entry.body}>{entry.body}</div>
                  <div class="muted mono sub">
                    {entry.place || i18n.t("app.settings.cron.placeSilent")}{entry.role ? ` · @${entry.role}` : ""}{entry.nextAt ? ` · ${i18n.t("app.settings.cron.nextRun")} ${new Date(entry.nextAt).toLocaleString()}` : ""}
                  </div>
                {/if}
              </div>
              <div class="btn-row">
                <button type="button" class="btn btn-sm" onclick={() => toggleCronPause(entry)}>
                  <Icon name={entry.paused ? "play" : "pause"} size={14} />
                  <span>{entry.paused ? i18n.t("app.settings.cron.resume") : i18n.t("app.settings.cron.pause")}</span>
                </button>
                <button type="button" class="btn btn-sm" onclick={() => runCronNow(entry.id)}>
                  {i18n.t("app.settings.cron.runNow")}
                </button>
                {#if entry.schedule.kind === "webhook"}
                  <button type="button" class="btn btn-sm" onclick={() => resetCronToken(entry.id)}>
                    <Icon name="key" size={14} />
                    <span>{i18n.t("app.settings.cron.resetToken")}</span>
                  </button>
                {/if}
                <button type="button" class="btn btn-sm" onclick={() => toggleCronHistory(entry.id)}>
                  {i18n.t("app.settings.cron.history")}
                </button>
                <a class="btn btn-sm" href={`#/activity?entry=${entry.id}`}>
                  {i18n.t("app.settings.cron.viewInActivity")}
                </a>
                <button type="button" class="btn btn-sm" onclick={() => editCron(entry)}>{i18n.t("app.common.edit")}</button>
                <button type="button" class="btn btn-sm" onclick={() => deleteCron(entry.id)}>{i18n.t("app.common.delete")}</button>
              </div>
            </div>

            {#if cronHistoryOpen[entry.id]}
              <div class="cron-history">
                {#each cronHistories[entry.id] ?? [] as trig (trig.id)}
                  <div class="hist-row mono">
                    <span>{new Date(trig.at).toLocaleString()}</span>
                    <span class="pill">{i18n.t(`app.settings.cron.status.${trig.status}`)}</span>
                    <span class="muted hist-out">{trig.output}</span>
                  </div>
                {:else}
                  <span class="muted">{i18n.t("app.common.none")}</span>
                {/each}
              </div>
            {/if}
          </div>
        {/each}
      </div>
    {/if}

  </section>


  {#if cronDialogOpen}
    <div class="modal-backdrop">
      <div class="modal-card card cron-dialog" role="dialog" aria-modal="true" aria-labelledby="cron-dialog-title">
        <div class="modal-head">
          <h3 id="cron-dialog-title">{cronForm.editId ? i18n.t("app.common.edit") : i18n.t("app.settings.cron.newEntry")}</h3>
          <button type="button" class="btn btn-sm" aria-label={i18n.t("app.common.close")} onclick={closeCronDialog}>
            <Icon name="close" size={15} />
          </button>
        </div>
        <div class="form-grid">
          <div class="field span-2">
            <label for="c-name">{i18n.t("app.settings.cron.name")}</label>
            <input id="c-name" class="input" bind:value={cronForm.name} />
          </div>
          <div class="field">
            <label for="c-kind">{i18n.t("app.settings.cron.kind")}</label>
            <select id="c-kind" class="input" bind:value={cronForm.kind}>
              <option value="task">{i18n.t("app.settings.cron.task")}</option>
              <option value="job">{i18n.t("app.settings.cron.job")}</option>
              <option value="watch">{i18n.t("app.settings.cron.watch")}</option>
            </select>
          </div>
          <div class="field">
            <label for="c-sk">{i18n.t("app.settings.cron.scheduleKind")}</label>
            <select id="c-sk" class="input" bind:value={cronForm.scheduleKind}>
              <option value="cron">{i18n.t("app.settings.cron.scheduleCron")}</option>
              <option value="once">{i18n.t("app.settings.cron.scheduleOnce")}</option>
              <option value="webhook">{i18n.t("app.settings.cron.webhook")}</option>
            </select>
          </div>
          {#if cronForm.scheduleKind !== "webhook"}
            <div class="field">
              <label for="c-sv">{cronForm.scheduleKind === "cron" ? i18n.t("app.settings.cron.cronExpr") : i18n.t("app.settings.cron.onceAt")}</label>
              <input id="c-sv" class="input mono" bind:value={cronForm.scheduleValue} />
            </div>
          {/if}
          <div class="field">
            <label for="c-place">{i18n.t("app.settings.cron.place")}</label>
            <select id="c-place" class="input" value={customPlace ? CUSTOM_PLACE : cronForm.place} onchange={(ev) => onPlaceChange(ev.currentTarget.value)}>
              {#if cronForm.kind !== "watch"}
                <option value="">{i18n.t("app.settings.cron.placeSilent")}</option>
              {/if}
              {#each placeGroups as [platform, group] (platform)}
                <optgroup label={platform}>
                  {#each group as p (p.id)}
                    <option value={p.id}>{p.home ? `${p.title} · ${i18n.t("app.settings.cron.placeHome")}` : p.title}</option>
                  {/each}
                </optgroup>
              {/each}
              <option value={CUSTOM_PLACE}>{i18n.t("app.settings.cron.placeCustom")}</option>
            </select>
            {#if customPlace}
              <input class="input mono" bind:value={cronForm.place} placeholder="discord:dm-123" aria-label={i18n.t("app.settings.cron.placeCustom")} />
            {/if}
          </div>
          <div class="field">
            <label for="c-role">{i18n.t("app.settings.cron.role")}</label>
            <input id="c-role" class="input mono" bind:value={cronForm.role} placeholder={cronForm.kind === "watch" ? "smol" : "cron"} />
          </div>
          {#if cronForm.kind === "watch"}
            {#if cronForm.scheduleKind === "webhook"}
              <div class="field span-2">
                <label class="btn-row" for="c-dedup">
                  <input id="c-dedup" type="checkbox" bind:checked={cronForm.dedup} />
                  <span>{i18n.t("app.settings.cron.dedup")}</span>
                </label>
              </div>
            {:else}
              <div class="field">
                <label for="c-gate-type">{i18n.t("app.settings.cron.gateType")}</label>
                <select id="c-gate-type" class="input" bind:value={cronForm.gateType}>
                  <option value="mcp">MCP</option>
                  <option value="script">{i18n.t("app.settings.cron.script")}</option>
                </select>
              </div>
              {#if cronForm.gateType === "mcp"}
                <div class="field">
                  <label for="c-gate-server">{i18n.t("app.settings.cron.gateServer")}</label>
                  <select id="c-gate-server" class="input" bind:value={cronForm.gateServer}>
                    <option value="">—</option>
                    {#each mcpServers as s (s.name)}
                      <option value={s.name}>{s.name}</option>
                    {/each}
                  </select>
                </div>
                <div class="field">
                  <label for="c-gate-tool">{i18n.t("app.settings.cron.gateTool")}</label>
                  <input id="c-gate-tool" class="input mono" bind:value={cronForm.gateTool} placeholder="search" />
                </div>
                <div class="field span-2">
                  <label for="c-gate-args">{i18n.t("app.settings.cron.gateArgs")}</label>
                  <textarea id="c-gate-args" rows={3} class="input mono" bind:value={cronForm.gateArgs}></textarea>
                </div>
              {:else}
                <div class="field span-2">
                  <label for="c-gate-script">{i18n.t("app.settings.cron.gateScript")}</label>
                  <input id="c-gate-script" class="input mono" bind:value={cronForm.gateScript} placeholder="check-mail.sh" />
                </div>
              {/if}
            {/if}
            <div class="field span-2">
              <label for="c-criteria">{i18n.t("app.settings.cron.criteria")}</label>
              <textarea id="c-criteria" rows={3} class="input" bind:value={cronForm.criteria} placeholder={i18n.t("app.settings.cron.criteriaPlaceholder")}></textarea>
            </div>
          {:else}
            <div class="field span-2">
              <label for="c-body">{i18n.t("app.settings.cron.body")}</label>
              <textarea id="c-body" rows={6} class="input mono" bind:value={cronForm.body}></textarea>
            </div>
            <div class="field span-2">
              <label for="c-pre">{i18n.t("app.settings.cron.preGrants")}</label>
              <textarea id="c-pre" rows={2} class="input mono" bind:value={cronForm.preGrantsText} placeholder="read(/workspace/*)"></textarea>
            </div>
          {/if}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" onclick={closeCronDialog}>{i18n.t("app.common.cancel")}</button>
          <button type="button" class="btn btn-primary" disabled={cronSaveDisabled()} onclick={submitCron}>
            {i18n.t("app.common.save")}
          </button>
        </div>
      </div>
    </div>
  {/if}
{:else if tab === "memory" && memoryData}
  <section class="card section-card">
    <div class="row-between">
      <h2>{i18n.t("app.settings.memory.upkeepTitle")}</h2>
      <div class="btn-row">
        {#if !memoryData.upkeep.entry || memoryData.upkeep.entry.paused}
          <button type="button" class="btn btn-sm" onclick={enableUpkeep}>
            {i18n.t("app.settings.memory.reEnableUpkeep")}
          </button>
        {/if}
        <button type="button" class="btn btn-primary btn-sm" disabled={upkeepRunning} onclick={runUpkeepNow}>
          {upkeepRunning ? i18n.t("app.settings.memory.runningUpkeep") : i18n.t("app.settings.memory.runUpkeepNow")}
        </button>
      </div>
    </div>
    {#if !memoryData.upkeep.entry}
      <p class="muted">{i18n.t("app.settings.memory.upkeepOff")}</p>
    {/if}
    <p class="muted sub mono">
      {#if memoryData.upkeep.lastTrigger}
        {i18n.t("app.settings.memory.lastRun")}: {new Date(memoryData.upkeep.lastTrigger.at).toLocaleString()} ({memoryData.upkeep.lastTrigger.status}) {memoryData.upkeep.lastTrigger.output}
      {:else}
        {i18n.t("app.settings.memory.neverRan")}
      {/if}
    </p>
  </section>

  {#each [["memory", "MEMORY.md"], ["user", "USER.md"], ["soul", "SOUL.md"]] as [key, filename]}
    {@const k = key as "memory" | "user" | "soul"}
    {@const fileInfo = memoryData.files[k]}
    {@const used = fileInfo.error ? fileInfo.bytes : utf8Bytes(memDraft[k])}
    {@const max = fileInfo.maxBytes}
    {@const over = used > max || Boolean(fileInfo.overLimit && used > max)}
    <section class="card section-card">
      <div class="row-between">
        <h3 class="mono">{filename}</h3>
        <span class="mono sub" class:over-limit={over}>
          {i18n.t("app.settings.memory.bytesUsed", { used, max })}
        </span>
      </div>
      {#if fileInfo.error}
        <div class="alert alert-error">{fileInfo.error}</div>
      {:else if over}
        <div class="alert alert-warning">{i18n.t("app.settings.memory.overLimitHint")}</div>
      {/if}
      <textarea rows={8} class="input mono" bind:value={memDraft[k]} disabled={Boolean(fileInfo.error)}></textarea>
      <div>
        <button type="button" class="btn btn-primary" disabled={busy || over || Boolean(fileInfo.error)} onclick={() => saveMemoryFile(k)}>
          {i18n.t("app.common.save")}
        </button>
      </div>
    </section>
  {/each}

  <section class="card section-card">
    <div class="row-between">
      <h3>{i18n.t("app.settings.memory.notesTitle")}</h3>
      <button type="button" class="btn btn-sm" onclick={() => { newNoteOpen = !newNoteOpen; }}>
        <Icon name="add" size={15} />
        <span>{i18n.t("app.settings.memory.newNote")}</span>
      </button>
    </div>

    {#if newNoteOpen}
      <form class="install-bar" onsubmit={(e) => { e.preventDefault(); startNewNote(); }}>
        <input
          class="input mono"
          placeholder={i18n.t("app.settings.memory.newNoteSlugPlaceholder")}
          bind:value={newNoteSlug}
        />
        <button type="submit" class="btn btn-primary btn-sm" disabled={!newNoteSlug.trim()}>
          {i18n.t("app.common.save")}
        </button>
        <button type="button" class="btn btn-sm" onclick={() => { newNoteOpen = false; newNoteSlug = ""; }}>
          {i18n.t("app.common.cancel")}
        </button>
      </form>
    {/if}

    <input
      type="search"
      class="input"
      placeholder={i18n.t("app.settings.memory.notesSearchPlaceholder")}
      bind:value={noteQuery}
      oninput={() => void loadNotes()}
    />

    {#if notesList.length === 0}
      <p class="muted">{i18n.t("app.settings.memory.notesEmpty")}</p>
    {:else}
      <div class="item-list">
        {#each notesList as n (n.slug)}
          <button
            type="button"
            class="item-row note-row"
            class:note-active={activeNote?.slug === n.slug}
            onclick={() => void openNote(n.slug)}
          >
            <div>
              <strong>{n.title}</strong>
              <span class="muted mono sub"> ({n.slug})</span>
              <div class="btn-row" style="margin-top: 4px;">
                {#each n.keywords as kw}
                  <span class="pill">{kw}</span>
                {/each}
              </div>
            </div>
            <span class="muted mono sub">{n.bytes} B</span>
          </button>
        {/each}
      </div>
    {/if}

    {#if activeNote}
      {@const maxNoteBytes = memoryData.noteMaxBytes ?? 2048}
      {@const usedNoteBytes = utf8Bytes(noteDraft)}
      {@const overNote = usedNoteBytes > maxNoteBytes}
      <hr class="sep" />
      <div class="row-between">
        <h4 class="mono">{activeNote.slug}.md</h4>
        <span class="mono sub" class:over-limit={overNote}>
          {i18n.t("app.settings.memory.bytesUsed", { used: usedNoteBytes, max: maxNoteBytes })}
        </span>
      </div>
      {#if overNote}
        <div class="alert alert-warning">{i18n.t("app.settings.memory.overLimitHint")}</div>
      {/if}
      <textarea rows={8} class="input mono" bind:value={noteDraft}></textarea>
      {#if activeNote.links.length > 0}
        <div class="btn-row sub">
          <span class="muted">{i18n.t("app.settings.memory.links")}:</span>
          {#each activeNote.links as link (link.slug)}
            {#if link.missing}
              <span class="pill note-missing">{link.slug} ({i18n.t("app.settings.memory.missing")})</span>
            {:else}
              <button type="button" class="pill note-chip" onclick={() => void openNote(link.slug)}>{link.slug}</button>
            {/if}
          {/each}
        </div>
      {/if}
      {#if activeNote.backlinks.length > 0}
        <div class="btn-row sub">
          <span class="muted">{i18n.t("app.settings.memory.backlinks")}:</span>
          {#each activeNote.backlinks as back (back)}
            <button type="button" class="pill note-chip" onclick={() => void openNote(back)}>{back}</button>
          {/each}
        </div>
      {/if}
      <div class="btn-row">
        <button type="button" class="btn btn-primary" disabled={busy || overNote} onclick={saveNote}>
          {i18n.t("app.common.save")}
        </button>
        <button type="button" class="btn" disabled={busy} onclick={deleteNote}>
          {i18n.t("app.common.delete")}
        </button>
      </div>
    {/if}
  </section>
{:else if tab === "approval"}
  <section class="card section-card">
    <div class="form-grid">
      <div class="field">
        <label for="ap-mode">{i18n.t("app.settings.approval.mode")}</label>
        <select id="ap-mode" class="input" bind:value={apMode}>
          <option value="ask">{i18n.t("app.settings.approval.modeAsk")}</option>
          <option value="auto">{i18n.t("app.settings.approval.modeAuto")}</option>
        </select>
      </div>
    </div>
    <div class="field">
      <label for="ap-pol">{i18n.t("app.settings.approval.policy")}</label>
      <textarea id="ap-pol" rows={4} class="input mono" bind:value={apPolicy}></textarea>
    </div>
    <div>
      <button type="button" class="btn btn-primary" disabled={busy} onclick={saveApproval}>
        {i18n.t("app.common.save")}
      </button>
    </div>

    <hr class="sep" />
    <h3>{i18n.t("app.settings.approval.savedRulesTitle")}</h3>
    {#if savedAllowRules.length === 0}
      <p class="muted">{i18n.t("app.settings.approval.noSavedRules")}</p>
    {:else}
      <div class="item-list">
        {#each savedAllowRules as rule, idx (idx)}
          <div class="item-row">
            <span class="mono">{rule}</span>
            <button type="button" class="btn btn-sm" onclick={() => deleteAllowRule(rule)}>
              <Icon name="delete" size={14} />
              <span>{i18n.t("app.common.delete")}</span>
            </button>
          </div>
        {/each}
      </div>
    {/if}
  </section>
{/if}

<style>
  .section-card {
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .section-card h2,
  .section-card h3 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
  .row-between {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .install-bar {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .install-bar .input {
    flex: 1;
    min-width: 200px;
  }
  .install-box {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: var(--space-3);
    background: var(--surface-1);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .prompt-title {
    font-weight: 600;
  }
  .prompt-pre {
    margin: 0;
    white-space: pre-wrap;
    font-size: 12px;
    max-height: 220px;
    overflow: auto;
  }
  .item-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .item-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--surface-1);
    flex-wrap: wrap;
  }
  .cron-card {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
  }
  .cron-card a.btn {
    text-decoration: none;
  }
  .cron-dialog {
    max-width: 640px;
  }
  /* A long prompt (the upkeep's is a page) shows its first two lines; the whole text is on hover and in Edit. */
  .cron-body {
    margin-top: 4px;
    white-space: pre-wrap;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .cron-history {
    padding: 8px 10px;
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 12px;
  }
  .hist-row {
    display: flex;
    gap: 8px;
    align-items: baseline;
    flex-wrap: wrap;
  }
  .hist-out {
    word-break: break-word;
  }
  .sub {
    font-size: 12px;
  }
  .pill {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: var(--radius-pill);
    background: var(--surface-2);
    color: var(--text-muted);
  }
  .pill.warn {
    background: var(--warning-bg);
    color: var(--warning);
  }
  .over-limit {
    color: var(--danger);
    font-weight: 600;
  }
  .note-row {
    width: 100%;
    text-align: left;
    border: 1px solid transparent;
    cursor: pointer;
    font: inherit;
    color: inherit;
  }
  .note-row:hover,
  .note-active {
    border-color: var(--border);
  }
  .note-chip {
    border: none;
    cursor: pointer;
    font: inherit;
    color: inherit;
  }
  .note-missing {
    opacity: 0.55;
  }
  .form-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
    gap: var(--space-3);
  }
  .span-2 {
    grid-column: span 2;
  }
  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .field label {
    font-size: 12px;
    color: var(--text-muted);
    font-weight: 500;
  }
  .btn-row {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
    align-items: center;
  }
  .btn-sm {
    padding: 5px 12px;
    font-size: 13px;
  }
  .sep {
    border: none;
    border-top: 1px solid var(--border);
    margin: var(--space-2) 0;
  }
  .alert-ok {
    padding: var(--space-2) var(--space-3);
    border-radius: var(--radius-sm);
    background: var(--success-bg);
    color: var(--success);
  }

  @media (max-width: 720px) {
    .span-2 {
      grid-column: span 1;
    }
  }
</style>
