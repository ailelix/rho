<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import LogsTab from "../components/LogsTab.svelte";
  import Modal from "../components/Modal.svelte";
  import PlatformsTab from "../components/PlatformsTab.svelte";
  import SettingsTwoTabs from "../components/SettingsTwoTabs.svelte";
  import { apiGet, apiPost, apiPut } from "../lib/api.ts";
  import { formatTokens } from "../lib/format.ts";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { decisionModelLists, modelLists, reloadModelLists } from "../lib/models.svelte.ts";
  import { touchesModelLists } from "../lib/model-cache.ts";
  import { initFonts } from "../lib/fonts.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { theme, type ThemeMode } from "../lib/theme.svelte.ts";
  import type { Language } from "../../../src/i18n/index.ts";
  import type { OAuthSessionState } from "../../../src/web/oauth.ts";
  import type { BuiltinProviderView, SettingsSnapshot } from "../../../src/web/settings.ts";
  import { liveNotes } from "../lib/live-notice.ts";
  import { defaultRoleRef } from "../lib/role-refs.ts";
  import { addableProviders, catalogModel, configuredProviders, providerReferences } from "../lib/providers.ts";

  type TabId = "providers" | "roles" | "platforms" | "agents" | "general" | "web" | "mcp" | "skills" | "cron" | "approval" | "logs";

  const TABS: TabId[] = ["providers", "roles", "platforms", "agents", "general", "web", "mcp", "skills", "cron", "approval", "logs"];

  let tab = $state<TabId>("providers");
  let loading = $state(true);
  let saving = $state(false);
  let restarting = $state(false);
  let destroyed = false;
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let snapshot = $state<SettingsSnapshot | null>(null);

  // Providers & models drafts
  let keyEdits = $state<Record<string, string>>({});
  let openSecretKeyFor = $state<string | null>(null);
  let customProvidersDraft = $state<{ id: string; baseUrl: string; api: string; apiKeyEnv: string; secret: string }[]>([]);
  let modelsDraft = $state<{ ref: string; contextWindow: string; vision?: boolean }[]>([]);
  let newProvider = $state({ id: "", baseUrl: "", api: "openai-completions", apiKeyEnv: "", secret: "" });
  /** The Add provider dialog: pick a built-in (search), enter its key, or fill the custom-provider form. */
  let addDialog = $state<{ step: "pick" | "key" | "custom" | "envOnly"; query: string; provider?: BuiltinProviderView; key: string } | null>(null);
  let providerDialogError = $state<string | null>(null);
  /** The built-in provider the Remove confirmation is open for. */
  let removeTarget = $state<BuiltinProviderView | null>(null);
  let newModel = $state({ ref: "", contextWindow: "128000", vision: false });

  // OAuth modal state
  let oauthState = $state<OAuthSessionState | null>(null);
  let oauthInput = $state("");
  let oauthTimer: ReturnType<typeof setInterval> | undefined;

  // Roles draft
  let rolesDraft = $state<{ name: string; model: string; fallback: string }[]>([]);
  /** Why the default role cannot be saved as typed: it references another role. */
  const defaultRoleError = $derived.by(() => {
    const ref = defaultRoleRef(rolesDraft);
    return ref ? i18n.t("app.settings.roles.defaultNoRef", { ref }) : "";
  });

  // General draft
  let genTimezone = $state("");
  let genRuns = $state({
    maxTurns: 200,
    maxMinutes: 20,
    progressEvery: 10,
    progress: "default" as "default" | "detailed",
    cleanupProgress: false,
    busyInput: "steer" as "steer" | "queue",
    autoResume: true,
  });
  let genSessions = $state({ idleDisposeMinutes: 30, compactAt: 0.7 });
  let genGoal = $state({ maxRounds: 20, maxHours: 4 });
  let genLog = $state({ level: "info" as "debug" | "info" | "warn" | "error", maxSizeMb: 10, keep: 5 });
  let genExperimental = $state({ approvalDecision: false });
  let genSearch = $state({ provider: "off", apiKeyEnv: "", apiKeyValue: "", baseUrl: "" });

  // External agents drafts
  let acpDraft = $state<{ name: string; command: string; args: string; cwd: string; env: string }[]>([]);
  let newAcp = $state({ name: "", command: "", args: "", cwd: "", env: "" });
  let acpDialogOpen = $state(false);
  let acpDialogError = $state<string | null>(null);
  let a2aAgentsDraft = $state<{ name: string; url: string; tokenRef: string; tokenValue: string }[]>([]);
  let newA2aAgent = $state({ name: "", url: "", tokenRef: "", tokenValue: "" });
  let a2aDialogOpen = $state(false);
  let a2aDialogError = $state<string | null>(null);

  // Web draft
  let webDraft = $state({
    enabled: true,
    listen: "127.0.0.1:7300",
    trustedLanText: "",
    trustedProxiesText: "",
    hostsText: "",
    username: "",
    password: "",
  });

  function syncDrafts(s: SettingsSnapshot): void {
    snapshot = s;
    customProvidersDraft = s.providers.custom.map((c) => ({
      id: c.id,
      baseUrl: c.baseUrl,
      api: c.api,
      apiKeyEnv: c.apiKeyEnv ?? "",
      secret: "",
    }));
    modelsDraft = s.providers.models.map((m) => ({
      ref: m.ref,
      contextWindow: m.contextWindow !== undefined ? String(m.contextWindow) : "",
      ...(m.vision !== undefined ? { vision: m.vision } : {}),
    }));

    const existingRoles = new Map(s.roles.entries.map((r) => [r.name, r]));
    const seen = new Set<string>();
    const list: { name: string; model: string; fallback: string }[] = [];
    for (const name of s.roles.builtinNames) {
      seen.add(name);
      const r = existingRoles.get(name);
      list.push({ name, model: r?.model ?? "", fallback: r?.fallback.join(", ") ?? "" });
    }
    for (const r of s.roles.entries) {
      if (!seen.has(r.name)) {
        list.push({ name: r.name, model: r.model, fallback: r.fallback.join(", ") });
      }
    }
    rolesDraft = list;

    genTimezone = s.general.timezone;
    genRuns = { ...s.general.runs };
    genSessions = { ...s.general.sessions };
    genGoal = { ...s.general.goal };
    genLog = { ...s.general.log };
    genExperimental = { ...s.general.experimental };
    genSearch = {
      provider: s.general.search.provider || "off",
      apiKeyEnv: s.general.search.apiKeyEnv,
      apiKeyValue: "",
      baseUrl: s.general.search.baseUrl,
    };

    acpDraft = s.acp.map((a) => ({
      name: a.name,
      command: a.command,
      args: a.args.join("\n"),
      cwd: a.cwd,
      env: Object.entries(a.env).map(([k, v]) => `${k}=${v}`).join("\n"),
    }));
    a2aAgentsDraft = s.a2a.agents.map((a) => ({ name: a.name, url: a.url, tokenRef: a.tokenRef, tokenValue: "" }));

    webDraft = {
      enabled: s.web.enabled,
      listen: s.web.listen,
      trustedLanText: s.web.trustedLan.join("\n"),
      trustedProxiesText: s.web.trustedProxies.join("\n"),
      hostsText: s.web.hosts.join("\n"),
      username: "",
      password: "",
    };
  }

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      const s = await apiGet<SettingsSnapshot>("/api/settings");
      syncDrafts(s);
      // A page opened while serve drains for a restart shows it, rather than offering the button again.
      if (s.restarting && !restarting) {
        restarting = true;
        void waitForRestart(s.bootId);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      loading = false;
    }
  }

  let noticeTimer: ReturnType<typeof setTimeout> | undefined;

  function showNotice(msg: string, ms = 2600): void {
    notice = msg;
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => {
      if (notice === msg) notice = null;
    }, ms);
  }

  function showSaved(next?: SettingsSnapshot, prevPending: string[] = []): void {
    // The pickers' hints come from cached lists: a live provider, model or key change makes them stale now.
    if (next && touchesModelLists(next.appliedLive)) reloadModelLists();
    if (next && next.appliedLive.length > 0) {
      const notes = liveNotes(next.appliedLive).map((n) =>
        i18n.t(n === "models" ? "app.settings.liveNoteModels" : n === "sessions" ? "app.settings.liveNoteSessions" : "app.settings.liveNoteGoal"),
      );
      const msg = [i18n.t("app.settings.savedApplied", { keys: next.appliedLive.join(", ") }), ...notes].join(i18n.lang === "zh-CN" ? "" : " ");
      showNotice(msg, 4500);
      return;
    }
    if (next && next.pendingRestart.some((k) => !prevPending.includes(k))) {
      showNotice(i18n.t("app.settings.savedRestartOnly"), 3200);
      return;
    }
    showNotice(i18n.t("app.common.saved"), 2200);
  }

  function setLanguage(lang: Language): void {
    i18n.setLang(lang);
    initFonts(lang);
  }

  async function saveProviderSecret(envName: string): Promise<void> {
    const val = keyEdits[envName]?.trim();
    if (!envName || !val) return;
    await saveProvidersPayload({ secrets: { [envName]: val } });
    keyEdits[envName] = "";
    openSecretKeyFor = null;
  }

  async function saveProvidersPayload(extra: { secrets?: Record<string, string> } = {}): Promise<boolean> {
    if (!snapshot) return false;
    saving = true;
    error = null;
    try {
      const providers: Record<string, { baseUrl?: string; api?: string; apiKeyEnv?: string }> = {};
      for (const b of snapshot.providers.builtins) {
        if (b.override?.baseUrl || b.override?.apiKeyEnv) {
          providers[b.id] = {
            ...(b.override.baseUrl ? { baseUrl: b.override.baseUrl } : {}),
            ...(b.override.apiKeyEnv ? { apiKeyEnv: b.override.apiKeyEnv } : {}),
          };
        }
      }
      const secrets: Record<string, string> = { ...(extra.secrets ?? {}) };
      for (const c of customProvidersDraft) {
        if (!c.id.trim()) continue;
        providers[c.id.trim()] = {
          baseUrl: c.baseUrl.trim(),
          api: c.api.trim() || "openai-completions",
          ...(c.apiKeyEnv.trim() ? { apiKeyEnv: c.apiKeyEnv.trim() } : {}),
        };
        if (c.apiKeyEnv.trim() && c.secret) secrets[c.apiKeyEnv.trim()] = c.secret;
      }

      const models: Record<string, { contextWindow?: number; vision?: boolean }> = {};
      for (const m of modelsDraft) {
        if (!m.ref.trim()) continue;
        const cw = Number(m.contextWindow);
        models[m.ref.trim()] = {
          ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: cw } : {}),
          ...(m.vision !== undefined ? { vision: m.vision } : {}),
        };
      }

      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/providers", { providers, models, secrets });
      syncDrafts(next);
      showSaved(next, prevPending);
      return true;
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
      return false;
    } finally {
      saving = false;
    }
  }

  function openAddDialog(): void {
    newProvider = { id: "", baseUrl: "", api: "openai-completions", apiKeyEnv: "", secret: "" };
    providerDialogError = null;
    addDialog = { step: "pick", query: "", key: "" };
  }

  function pickProvider(p: BuiltinProviderView): void {
    if (!addDialog) return;
    // A provider that takes both (Anthropic) asks for the key first and offers its OAuth sign-in beside it.
    if (p.apiKeyEnv) {
      addDialog = { ...addDialog, step: "key", provider: p, key: "" };
    } else if (p.auth === "oauth") {
      addDialog = null;
      void startOAuth(p.id);
    } else {
      addDialog = { ...addDialog, step: "envOnly", provider: p };
    }
  }

  async function saveAddedKey(): Promise<void> {
    const env = addDialog?.provider?.apiKeyEnv;
    const key = addDialog?.key.trim();
    if (!env || !key) return;
    if (await saveProvidersPayload({ secrets: { [env]: key } })) addDialog = null;
    else providerDialogError = error ?? i18n.t("app.common.error");
  }

  async function removeProvider(p: BuiltinProviderView): Promise<void> {
    saving = true;
    error = null;
    try {
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPost<SettingsSnapshot>("/api/settings/providers/remove", { id: p.id });
      syncDrafts(next);
      removeTarget = null;
      const after = next.providers.builtins.find((b) => b.id === p.id);
      if (after?.configured && after.keySource === "environment") {
        showNotice(i18n.t("app.settings.providers.stillConfigured", { env: after.apiKeyEnv ?? "" }), 3200);
      } else {
        showSaved(next, prevPending);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  async function addCustomProvider(): Promise<void> {
    if (!newProvider.id.trim() || !newProvider.baseUrl.trim()) {
      providerDialogError = i18n.t("app.settings.providers.requiredFields");
      return;
    }
    const candidate = {
      id: newProvider.id.trim(),
      baseUrl: newProvider.baseUrl.trim(),
      api: newProvider.api.trim() || "openai-completions",
      apiKeyEnv: newProvider.apiKeyEnv.trim(),
      secret: newProvider.secret,
    };
    customProvidersDraft = [...customProvidersDraft, candidate];
    const ok = await saveProvidersPayload();
    if (!ok) {
      customProvidersDraft = customProvidersDraft.filter((cp) => cp !== candidate);
      providerDialogError = error ?? i18n.t("app.common.error");
      return;
    }
    providerDialogError = null;
    addDialog = null;
    newProvider = { id: "", baseUrl: "", api: "openai-completions", apiKeyEnv: "", secret: "" };
  }

  /** A model the catalog knows fills in its context window and vision; the owner can still change them. */
  function fillFromCatalog(ref: string): void {
    const m = catalogModel(modelLists.providers, ref);
    if (!m) return;
    if (m.contextWindow !== undefined) newModel.contextWindow = String(m.contextWindow);
    if (m.vision !== undefined) newModel.vision = m.vision;
  }

  function addModelOverride(): void {
    if (!newModel.ref.trim()) return;
    modelsDraft = [...modelsDraft, { ...newModel, ref: newModel.ref.trim() }];
    newModel = { ref: "", contextWindow: "128000", vision: false };
    void saveProvidersPayload();
  }

  async function saveRoles(): Promise<void> {
    if (defaultRoleError) {
      notice = null;
      error = defaultRoleError;
      return;
    }
    saving = true;
    error = null;
    try {
      const roles: Record<string, { model: string; fallback: string[] } | string> = {};
      for (const r of rolesDraft) {
        const m = r.model.trim();
        if (!m) continue;
        const fb = r.fallback.split(",").map((x) => x.trim()).filter(Boolean);
        roles[r.name] = fb.length ? { model: m, fallback: fb } : m;
      }
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/roles", { roles });
      syncDrafts(next);
      showSaved(next, prevPending);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  async function savePlatforms(payload: Record<string, unknown>): Promise<void> {
    saving = true;
    error = null;
    try {
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/platforms", payload);
      syncDrafts(next);
      showSaved(next, prevPending);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  function parseEnvText(text: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return out;
  }

  async function saveAcp(): Promise<void> {
    saving = true;
    error = null;
    try {
      const splitLines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const agents = acpDraft
        .filter((a) => a.name.trim())
        .map((a) => ({
          name: a.name.trim(),
          command: a.command.trim(),
          args: splitLines(a.args),
          cwd: a.cwd.trim(),
          env: parseEnvText(a.env),
        }));
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/acp", { agents });
      syncDrafts(next);
      showSaved(next, prevPending);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  function openAcpDialog(): void {
    newAcp = { name: "", command: "", args: "", cwd: "", env: "" };
    acpDialogError = null;
    acpDialogOpen = true;
  }

  function addAcp(): void {
    if (!newAcp.name.trim() || !newAcp.command.trim()) {
      acpDialogError = i18n.t("app.settings.acp.required");
      return;
    }
    acpDraft = [...acpDraft, { ...newAcp }];
    acpDialogError = null;
    acpDialogOpen = false;
    newAcp = { name: "", command: "", args: "", cwd: "", env: "" };
  }

  async function saveA2a(): Promise<void> {
    saving = true;
    error = null;
    try {
      const agents = a2aAgentsDraft
        .filter((a) => a.name.trim())
        .map((a) => ({ name: a.name.trim(), url: a.url.trim(), tokenRef: a.tokenRef.trim(), tokenValue: a.tokenValue }));
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/a2a", { agents });
      syncDrafts(next);
      showSaved(next, prevPending);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  function openA2aDialog(): void {
    newA2aAgent = { name: "", url: "", tokenRef: "", tokenValue: "" };
    a2aDialogError = null;
    a2aDialogOpen = true;
  }

  function addA2aAgent(): void {
    if (!newA2aAgent.name.trim() || !newA2aAgent.url.trim()) {
      a2aDialogError = i18n.t("app.settings.a2a.required");
      return;
    }
    if (newA2aAgent.tokenRef.trim() && !/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(newA2aAgent.tokenRef.trim())) {
      a2aDialogError = i18n.t("app.settings.a2a.tokenRefInvalid");
      return;
    }
    a2aAgentsDraft = [...a2aAgentsDraft, { ...newA2aAgent }];
    a2aDialogError = null;
    a2aDialogOpen = false;
    newA2aAgent = { name: "", url: "", tokenRef: "", tokenValue: "" };
  }

  async function saveGeneral(): Promise<void> {
    saving = true;
    error = null;
    try {
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/general", {
        timezone: genTimezone.trim(),
        runs: genRuns,
        sessions: genSessions,
        goal: genGoal,
        log: genLog,
        experimental: genExperimental,
        search: genSearch,
      });
      syncDrafts(next);
      showSaved(next, prevPending);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  async function saveWeb(clearCredentials = false): Promise<void> {
    saving = true;
    error = null;
    try {
      const splitLines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      const prevPending = snapshot?.pendingRestart ?? [];
      const next = await apiPut<SettingsSnapshot>("/api/settings/web", {
        enabled: webDraft.enabled,
        listen: webDraft.listen.trim(),
        trustedLan: splitLines(webDraft.trustedLanText),
        trustedProxies: splitLines(webDraft.trustedProxiesText),
        hosts: splitLines(webDraft.hostsText),
        ...(clearCredentials
          ? { clearCredentials: true }
          : {
              ...(webDraft.username ? { username: webDraft.username } : {}),
              ...(webDraft.password ? { password: webDraft.password } : {}),
            }),
      });
      syncDrafts(next);
      showSaved(next, prevPending);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      saving = false;
    }
  }

  async function startOAuth(provider: string): Promise<void> {
    error = null;
    oauthInput = "";
    try {
      oauthState = await apiPost<OAuthSessionState>("/api/settings/oauth/start", { provider });
      if (oauthTimer) clearInterval(oauthTimer);
      oauthTimer = setInterval(() => {
        if (!oauthState) return;
        void apiGet<OAuthSessionState>(`/api/settings/oauth/${encodeURIComponent(oauthState.id)}`).then((s) => {
          oauthState = s;
          if (s.status === "done" || s.status === "error" || s.status === "cancelled") {
            if (oauthTimer) clearInterval(oauthTimer);
            oauthTimer = undefined;
            if (s.status === "done") void load();
          }
        });
      }, 450);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    }
  }

  async function answerOAuth(value: unknown, cancel = false): Promise<void> {
    if (!oauthState?.pendingPrompt) return;
    const promptId = oauthState.pendingPrompt.promptId;
    const id = oauthState.id;
    oauthInput = "";
    const res = await apiPost<{ state: OAuthSessionState }>(`/api/settings/oauth/${encodeURIComponent(id)}/answer`, {
      promptId,
      value,
      cancel,
    });
    oauthState = res.state;
  }

  function closeOAuth(): void {
    if (oauthTimer) {
      clearInterval(oauthTimer);
      oauthTimer = undefined;
    }
    oauthState = null;
  }

  function extractUrl(text: string): string | null {
    return /https?:\/\/[^\s)]+/.exec(text)?.[0] ?? null;
  }

  async function restartServe(): Promise<void> {
    if (restarting) return;
    restarting = true;
    error = null;
    const from = snapshot?.bootId;
    try {
      await apiPost("/api/system/restart");
    } catch (e) {
      restarting = false;
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
      return;
    }
    await waitForRestart(from);
  }

  /**
   * Waits for a new serve process (another bootId). The old one keeps answering while it drains running work,
   * so an answer alone does not mean the restart finished. Gives up only after the server stays unreachable.
   */
  async function waitForRestart(from: string | undefined): Promise<void> {
    let unreachableSince: number | null = null;
    while (!destroyed) {
      await new Promise((r) => setTimeout(r, 750));
      try {
        const s = await apiGet<SettingsSnapshot>("/api/settings");
        unreachableSince = null;
        if (s.bootId !== from || !s.restarting) {
          syncDrafts(s);
          restarting = false;
          return;
        }
      } catch {
        unreachableSince ??= Date.now();
        if (Date.now() - unreachableSince > 60_000) {
          restarting = false;
          error = i18n.t("app.common.error");
          return;
        }
      }
    }
  }

  onMount(() => {
    void load();
  });

  onDestroy(() => {
    destroyed = true;
    if (oauthTimer) clearInterval(oauthTimer);
    if (noticeTimer) clearTimeout(noticeTimer);
  });
</script>

<div class="page-scroll">
<div class="settings-page">
  <header class="page-head">
    <h1>{i18n.t("app.settings.title")}</h1>
    {#if notice}
      <span class="saved-pill">{notice}</span>
    {/if}
  </header>

  {#if restarting || (snapshot?.pendingRestart.length ?? 0) > 0}
    {@const restartParts = i18n.t("app.settings.restartNeeded", { keys: "\0" }).split("\0")}
    <div class="restart-banner card">
      {#if restarting}
        <span>{i18n.t("app.settings.restarting")}</span>
      {:else}
        <span>
          {restartParts[0]}<span class="mono">{snapshot?.pendingRestart.join(", ")}</span>{restartParts[1] ?? ""}
        </span>
      {/if}
      <button type="button" class="btn btn-primary" disabled={restarting} onclick={restartServe}>
        <Icon name="refresh" size={16} />
        <span>{i18n.t("app.settings.restartNow")}</span>
      </button>
    </div>
  {/if}

  {#if error}
    <div class="alert alert-error">{error}</div>
  {/if}

  <section class="card section-card appearance-bar">
    <h2>{i18n.t("app.settings.appearance.title")}</h2>
    <div class="appearance-controls">
      <div class="control-group">
        <span class="field-label">{i18n.t("app.settings.appearance.theme")}</span>
        <div class="seg-group">
          {#each [["system", "themeSystem"], ["dark", "themeDark"], ["light", "themeLight"]] as [mode, labelKey]}
            <button
              type="button"
              class="seg-btn"
              class:active={theme.mode === mode}
              onclick={() => theme.setMode(mode as ThemeMode)}
            >
              {i18n.t(`app.settings.appearance.${labelKey}`)}
            </button>
          {/each}
        </div>
      </div>

      <div class="control-group">
        <span class="field-label">{i18n.t("app.settings.appearance.language")}</span>
        <div class="seg-group">
          <button type="button" class="seg-btn" class:active={i18n.lang === "en"} onclick={() => setLanguage("en")}>
            English
          </button>
          <button
            type="button"
            class="seg-btn"
            class:active={i18n.lang === "zh-CN"}
            onclick={() => setLanguage("zh-CN")}
          >
            简体中文
          </button>
        </div>
      </div>
    </div>
  </section>

  <nav class="tab-bar" aria-label={i18n.t("app.settings.title")}>
    {#each TABS as tId}
      <button
        type="button"
        class="tab-btn"
        class:active={tab === tId}
        onclick={() => (tab = tId)}
      >
        {i18n.t(`app.settings.tabs.${tId}`)}
      </button>
    {/each}
  </nav>

  {#if loading && !snapshot}
    <p class="muted">{i18n.t("app.common.loading")}</p>
  {:else if snapshot}
    {#if tab === "providers"}
      {@const rows = configuredProviders(snapshot.providers)}
      <section class="card section-card">
        <div class="section-head">
          <h2>{i18n.t("app.settings.providers.configuredTitle")}</h2>
          {#if rows.length > 0}
            <button type="button" class="btn btn-sm" disabled={saving} onclick={openAddDialog}>
              <Icon name="add" size={16} />
              <span>{i18n.t("app.settings.providers.add")}</span>
            </button>
          {/if}
        </div>

        {#if rows.length === 0}
          <p class="muted">{i18n.t("app.settings.providers.noProviders")}</p>
          <div>
            <button type="button" class="btn btn-primary" disabled={saving} onclick={openAddDialog}>
              <Icon name="add" size={16} />
              <span>{i18n.t("app.settings.providers.add")}</span>
            </button>
          </div>
        {:else}
          <div class="sublist">
            {#each rows as row (`${row.kind}:${row.provider.id}`)}
              <div class="prov-row">
                <div class="prov-row-main">
                  <div class="prov-row-text">
                    {#if row.kind === "builtin"}
                      <span class="prov-name">{row.provider.name}</span>
                      <span class="muted mono prov-id">{row.provider.id}</span>
                      {#if row.provider.keySource === "environment"}
                        <div class="muted prov-note">{i18n.t("app.settings.providers.keyFromEnv", { env: row.provider.apiKeyEnv ?? "" })}</div>
                      {/if}
                    {:else}
                      <span class="prov-name mono">{row.provider.id}</span>
                      <div class="muted mono prov-note">{row.provider.api} · {row.provider.baseUrl}</div>
                    {/if}
                  </div>
                  <div class="prov-actions">
                    {#if row.kind === "builtin"}
                      {@const p = row.provider}
                      {#if p.auth === "oauth"}
                        <button type="button" class="btn btn-sm" onclick={() => startOAuth(p.id)}>
                          <Icon name="key" size={15} />
                          <span>{i18n.t("app.settings.providers.oauthLogin")}</span>
                        </button>
                      {/if}
                      {#if p.apiKeyEnv && p.keySource !== "environment"}
                        <button
                          type="button"
                          class="btn btn-sm"
                          onclick={() => (openSecretKeyFor = openSecretKeyFor === p.apiKeyEnv ? null : (p.apiKeyEnv ?? null))}
                        >
                          {p.hasSecret ? i18n.t("app.settings.providers.replaceSecret") : i18n.t("app.settings.providers.setApiKey")}
                        </button>
                      {/if}
                      <button type="button" class="btn btn-sm" disabled={saving} onclick={() => (removeTarget = p)}>
                        {i18n.t("app.settings.providers.remove")}
                      </button>
                    {:else}
                      {@const id = row.provider.id}
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={saving}
                        onclick={() => {
                          customProvidersDraft = customProvidersDraft.filter((cp) => cp.id !== id);
                          void saveProvidersPayload();
                        }}
                      >
                        {i18n.t("app.common.delete")}
                      </button>
                    {/if}
                  </div>
                </div>
                {#if row.kind === "builtin" && openSecretKeyFor && openSecretKeyFor === row.provider.apiKeyEnv}
                  {@const env = row.provider.apiKeyEnv}
                  <form
                    class="inline-secret"
                    onsubmit={(e) => {
                      e.preventDefault();
                      void saveProviderSecret(env);
                    }}
                  >
                    <input type="password" class="input mono" placeholder={env} bind:value={keyEdits[env]} autocomplete="off" />
                    <button type="submit" class="btn btn-primary btn-sm" disabled={saving}>{i18n.t("app.common.save")}</button>
                  </form>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </section>

      <section class="card section-card">
        <h2>{i18n.t("app.settings.providers.modelOverridesTitle")}</h2>

        {#if modelsDraft.length > 0}
          <div class="sublist">
            {#each modelsDraft as m, i (m.ref)}
              <div class="sublist-row">
                <div class="mono">
                  <strong>{m.ref}</strong>
                  {#if m.contextWindow}<span class="muted" title={m.contextWindow}> · {formatTokens(Number(m.contextWindow))}</span>{/if}
                  {#if m.vision}<span class="muted"> · {i18n.t("app.models.vision")}</span>{/if}
                </div>
                <button
                  type="button"
                  class="btn btn-sm"
                  onclick={() => {
                    modelsDraft = modelsDraft.filter((_, idx) => idx !== i);
                    void saveProvidersPayload();
                  }}
                >
                  {i18n.t("app.common.delete")}
                </button>
              </div>
            {/each}
          </div>
        {/if}

        <div class="form-grid">
          <div class="field">
            <span class="field-label">{i18n.t("app.settings.providers.modelRef")}</span>
            <ModelPicker mode="combo" bind:value={newModel.ref} placeholder="myllm/qwen3:32b" onPick={fillFromCatalog} />
          </div>
          <div class="field">
            <label for="nm-cw">{i18n.t("app.settings.providers.contextWindow")}</label>
            <input id="nm-cw" class="input mono" bind:value={newModel.contextWindow} />
          </div>
          <label class="check-row">
            <input type="checkbox" bind:checked={newModel.vision} />
            <span>{i18n.t("app.settings.providers.vision")}</span>
          </label>
        </div>
        <div>
          <button type="button" class="btn" disabled={saving} onclick={addModelOverride}>
            <Icon name="add" size={16} />
            <span>{i18n.t("app.settings.providers.addModel")}</span>
          </button>
        </div>
      </section>
    {:else if tab === "roles"}
      <section class="card section-card">
        <h2>{i18n.t("app.settings.roles.title")}</h2>
        <div class="roles-list">
          {#each rolesDraft as r (r.name)}
            {@const isDecisionApproval = Boolean(snapshot?.general.experimental.approvalDecision && r.name === "approval")}
            {@const roleRefs = !isDecisionApproval && r.name !== "default"}
            {@const roleExtras = !roleRefs
              ? []
              : rolesDraft
                  .filter((o) => o.name !== r.name && !(snapshot?.general.experimental.approvalDecision && o.name === "approval"))
                  .map((o) => `@${o.name}`)}
            <div class="role-row">
              <div class="role-name mono">{r.name}</div>
              <ModelPicker
                mode="combo"
                bind:value={r.model}
                lists={isDecisionApproval ? decisionModelLists : modelLists}
                extras={roleExtras}
                {roleRefs}
                placeholder={i18n.t("app.settings.roles.model")}
              />
              <input
                class="input mono"
                placeholder={i18n.t("app.settings.roles.fallback")}
                bind:value={r.fallback}
              />
              {#if r.name === "default" && defaultRoleError}
                <div class="role-error" role="alert">{defaultRoleError}</div>
              {/if}
            </div>
          {/each}
        </div>

        <div>
          <button type="button" class="btn btn-primary" disabled={saving} onclick={saveRoles}>
            {i18n.t("app.common.save")}
          </button>
        </div>
      </section>
    {:else if tab === "general"}
      <section class="card section-card">
        <div class="form-grid">
          <div class="field">
            <label for="gen-tz">{i18n.t("app.settings.general.timezone")}</label>
            <input id="gen-tz" class="input mono" bind:value={genTimezone} />
          </div>
        </div>

        <h3>{i18n.t("app.settings.general.runs")}</h3>
        <div class="form-grid">
          <div class="field">
            <label for="r-turns">{i18n.t("app.settings.general.maxTurns")}</label>
            <input id="r-turns" type="number" class="input mono" bind:value={genRuns.maxTurns} />
          </div>
          <div class="field">
            <label for="r-mins">{i18n.t("app.settings.general.maxMinutes")}</label>
            <input id="r-mins" type="number" class="input mono" bind:value={genRuns.maxMinutes} />
          </div>
          <div class="field">
            <label for="r-pevery">{i18n.t("app.settings.general.progressEvery")}</label>
            <input id="r-pevery" type="number" class="input mono" bind:value={genRuns.progressEvery} />
          </div>
          <div class="field">
            <label for="r-pmode">{i18n.t("app.settings.general.progressMode")}</label>
            <select id="r-pmode" class="input" bind:value={genRuns.progress}>
              <option value="default">{i18n.t("app.settings.general.progressDefault")}</option>
              <option value="detailed">{i18n.t("app.settings.general.progressDetailed")}</option>
            </select>
          </div>
          <div class="field">
            <label for="r-busy">{i18n.t("app.settings.general.busyInput")}</label>
            <select id="r-busy" class="input" bind:value={genRuns.busyInput}>
              <option value="steer">{i18n.t("app.settings.general.busySteer")}</option>
              <option value="queue">{i18n.t("app.settings.general.busyQueue")}</option>
            </select>
          </div>
          <label class="check-row">
            <input type="checkbox" bind:checked={genRuns.cleanupProgress} />
            <span>{i18n.t("app.settings.general.cleanupProgress")}</span>
          </label>
          <label class="check-row">
            <input type="checkbox" bind:checked={genRuns.autoResume} />
            <span>{i18n.t("app.settings.general.autoResume")}</span>
          </label>
        </div>

        <h3>{i18n.t("app.settings.general.sessions")}</h3>
        <div class="form-grid">
          <div class="field">
            <label for="s-idle">{i18n.t("app.settings.general.idleDisposeMinutes")}</label>
            <input id="s-idle" type="number" class="input mono" bind:value={genSessions.idleDisposeMinutes} />
          </div>
          <div class="field">
            <label for="s-comp">{i18n.t("app.settings.general.compactAt")}</label>
            <input id="s-comp" type="number" min="0" max="0.95" step="0.05" class="input mono" bind:value={genSessions.compactAt} />
          </div>
        </div>

        <h3>{i18n.t("app.settings.general.goal")}</h3>
        <div class="form-grid">
          <div class="field">
            <label for="g-rounds">{i18n.t("app.settings.general.goalMaxRounds")}</label>
            <input id="g-rounds" type="number" min="0" step="1" class="input mono" bind:value={genGoal.maxRounds} />
          </div>
          <div class="field">
            <label for="g-hours">{i18n.t("app.settings.general.goalMaxHours")}</label>
            <input id="g-hours" type="number" min="0" step="0.5" class="input mono" bind:value={genGoal.maxHours} />
          </div>
        </div>

        <h3>{i18n.t("app.settings.general.search")}</h3>
        <div class="form-grid">
          <div class="field">
            <label for="sr-prov">{i18n.t("app.settings.general.searchProvider")}</label>
            <select id="sr-prov" class="input mono" bind:value={genSearch.provider}>
              <option value="off">off</option>
              <option value="duckduckgo">duckduckgo</option>
              <option value="brave">brave</option>
              <option value="searxng">searxng</option>
              <option value="tavily">tavily</option>
              <option value="exa">exa</option>
            </select>
          </div>
          <div class="field">
            <label for="sr-env">{i18n.t("app.settings.general.searchApiKeyEnv")}</label>
            <input id="sr-env" class="input mono" bind:value={genSearch.apiKeyEnv} placeholder="BRAVE_API_KEY" />
          </div>
          <div class="field">
            <label for="sr-sec">{i18n.t("app.settings.general.searchSecret")}</label>
            <input
              id="sr-sec"
              type="password"
              class="input mono"
              bind:value={genSearch.apiKeyValue}
              placeholder={snapshot.general.search.hasSecret ? i18n.t("app.common.set") : ""}
              autocomplete="off"
            />
          </div>
          <div class="field">
            <label for="sr-url">{i18n.t("app.settings.general.searchBaseUrl")}</label>
            <input id="sr-url" class="input mono" bind:value={genSearch.baseUrl} placeholder="http://localhost:8080" />
          </div>
        </div>

        <h3>{i18n.t("app.settings.general.log")}</h3>
        <div class="form-grid">
          <div class="field">
            <label for="lg-lvl">{i18n.t("app.settings.general.logLevel")}</label>
            <select id="lg-lvl" class="input" bind:value={genLog.level}>
              <option value="debug">debug</option>
              <option value="info">info</option>
              <option value="warn">warn</option>
              <option value="error">error</option>
            </select>
          </div>
          <div class="field">
            <label for="lg-mb">{i18n.t("app.settings.general.logMaxSizeMb")}</label>
            <input id="lg-mb" type="number" min="1" class="input mono" bind:value={genLog.maxSizeMb} />
          </div>
          <div class="field">
            <label for="lg-keep">{i18n.t("app.settings.general.logKeep")}</label>
            <input id="lg-keep" type="number" min="0" class="input mono" bind:value={genLog.keep} />
          </div>
        </div>

        <h3>{i18n.t("app.settings.general.experimental")}</h3>
        <div class="form-grid">
          <div class="field span-2">
            <label class="check-row">
              <input type="checkbox" bind:checked={genExperimental.approvalDecision} />
              <span>{i18n.t("app.settings.general.approvalDecision")}</span>
            </label>
            <span class="muted" style="font-size: 12px">{i18n.t("app.settings.general.approvalDecisionHint")}</span>
          </div>
        </div>

        <div>
          <button type="button" class="btn btn-primary" disabled={saving} onclick={saveGeneral}>
            {i18n.t("app.common.save")}
          </button>
        </div>
      </section>
    {:else if tab === "platforms"}
      <PlatformsTab {snapshot} {saving} onSave={savePlatforms} />
    {:else if tab === "agents"}
      <section class="card section-card">
        <h2>{i18n.t("app.settings.acp.title")}</h2>
        {#if acpDraft.length === 0}
          <p class="muted">{i18n.t("app.settings.acp.empty")}</p>
        {/if}
        {#each acpDraft as a, i (i)}
          <div class="sublist-row">
            <div class="form-grid" style="flex:1">
              <div class="field">
                <label for={`acp-name-${i}`}>{i18n.t("app.settings.acp.name")}</label>
                <input id={`acp-name-${i}`} class="input mono" bind:value={a.name} />
              </div>
              <div class="field">
                <label for={`acp-cmd-${i}`}>{i18n.t("app.settings.acp.command")}</label>
                <input id={`acp-cmd-${i}`} class="input mono" bind:value={a.command} />
              </div>
              <div class="field span-2">
                <label for={`acp-args-${i}`}>{i18n.t("app.settings.acp.args")}</label>
                <textarea id={`acp-args-${i}`} class="input mono" rows={2} bind:value={a.args}></textarea>
              </div>
              <div class="field">
                <label for={`acp-cwd-${i}`}>{i18n.t("app.settings.acp.cwd")}</label>
                <input id={`acp-cwd-${i}`} class="input mono" bind:value={a.cwd} />
              </div>
              <div class="field">
                <label for={`acp-env-${i}`}>{i18n.t("app.settings.acp.env")}</label>
                <textarea id={`acp-env-${i}`} class="input mono" rows={2} bind:value={a.env}></textarea>
                <span class="muted">{i18n.t("app.settings.acp.envHint")}</span>
              </div>
            </div>
            <button type="button" class="btn btn-sm" onclick={() => (acpDraft = acpDraft.filter((_, idx) => idx !== i))}>
              {i18n.t("app.settings.acp.delete")}
            </button>
          </div>
        {/each}

        <div class="btn-row">
          <button type="button" class="btn" disabled={saving} onclick={openAcpDialog}>
            <Icon name="add" size={16} />
            <span>{i18n.t("app.settings.acp.add")}</span>
          </button>
          <button type="button" class="btn btn-primary" disabled={saving} onclick={saveAcp}>
            {i18n.t("app.common.save")}
          </button>
        </div>
      </section>

      <section class="card section-card">
        <h2>{i18n.t("app.settings.a2a.agentsTitle")}</h2>
        {#if a2aAgentsDraft.length === 0}
          <p class="muted">{i18n.t("app.settings.a2a.empty")}</p>
        {/if}
        {#each a2aAgentsDraft as a, i (i)}
          <div class="sublist-row">
            <div class="form-grid" style="flex:1">
              <div class="field">
                <label for={`a2a-name-${i}`}>{i18n.t("app.settings.a2a.name")}</label>
                <input id={`a2a-name-${i}`} class="input mono" bind:value={a.name} />
              </div>
              <div class="field span-2">
                <label for={`a2a-url-${i}`}>{i18n.t("app.settings.a2a.url")}</label>
                <input id={`a2a-url-${i}`} class="input mono" bind:value={a.url} />
              </div>
              <div class="field">
                <label for={`a2a-tokenref-${i}`}>{i18n.t("app.settings.a2a.tokenRef")}</label>
                <input id={`a2a-tokenref-${i}`} class="input mono" bind:value={a.tokenRef} placeholder={"${A2A_TOKEN}"} />
                <span class="muted">{i18n.t("app.settings.a2a.tokenHint")}</span>
              </div>
              <div class="field">
                <label for={`a2a-tokenvalue-${i}`}>{i18n.t("app.settings.a2a.tokenValue")}</label>
                <input id={`a2a-tokenvalue-${i}`} type="password" class="input mono" bind:value={a.tokenValue} autocomplete="off" />
              </div>
            </div>
            <button type="button" class="btn btn-sm" onclick={() => (a2aAgentsDraft = a2aAgentsDraft.filter((_, idx) => idx !== i))}>
              {i18n.t("app.settings.a2a.delete")}
            </button>
          </div>
        {/each}

        <div class="btn-row">
          <button type="button" class="btn" disabled={saving} onclick={openA2aDialog}>
            <Icon name="add" size={16} />
            <span>{i18n.t("app.settings.a2a.add")}</span>
          </button>
          <button type="button" class="btn btn-primary" disabled={saving} onclick={saveA2a}>
            {i18n.t("app.common.save")}
          </button>
        </div>
      </section>
    {:else if tab === "web"}
      <section class="card section-card">
        <label class="check-row">
          <input type="checkbox" bind:checked={webDraft.enabled} />
          <span>{i18n.t("app.settings.web.enabled")}</span>
        </label>

        <div class="form-grid">
          <div class="field">
            <label for="w-listen">{i18n.t("app.settings.web.listen")}</label>
            <input id="w-listen" class="input mono" bind:value={webDraft.listen} />
          </div>
        </div>

        <div class="form-grid">
          <div class="field">
            <label for="w-lan">{i18n.t("app.settings.web.trustedLan")}</label>
            <textarea id="w-lan" rows={3} class="input mono" bind:value={webDraft.trustedLanText}></textarea>
          </div>
          <div class="field">
            <label for="w-prx">{i18n.t("app.settings.web.trustedProxies")}</label>
            <textarea id="w-prx" rows={3} class="input mono" bind:value={webDraft.trustedProxiesText}></textarea>
          </div>
          <div class="field">
            <label for="w-hosts">{i18n.t("app.settings.web.hosts")}</label>
            <textarea id="w-hosts" rows={3} class="input mono" bind:value={webDraft.hostsText}></textarea>
          </div>
        </div>

        <h3>
          {i18n.t("app.settings.web.credentialsTitle")}
          <span class="status-pill" class:ok={snapshot.web.hasCredentials}>
            {snapshot.web.hasCredentials ? i18n.t("app.common.set") : i18n.t("app.common.notSet")}
          </span>
        </h3>
        <div class="form-grid">
          <div class="field">
            <label for="w-user">{i18n.t("app.settings.web.username")}</label>
            <input id="w-user" class="input mono" bind:value={webDraft.username} autocomplete="off" />
          </div>
          <div class="field">
            <label for="w-pass">{i18n.t("app.settings.web.password")}</label>
            <input id="w-pass" type="password" class="input mono" bind:value={webDraft.password} autocomplete="new-password" />
          </div>
        </div>

        <div class="btn-row">
          <button type="button" class="btn btn-primary" disabled={saving} onclick={() => saveWeb(false)}>
            {i18n.t("app.common.save")}
          </button>
          {#if snapshot.web.hasCredentials}
            <button type="button" class="btn" disabled={saving} onclick={() => saveWeb(true)}>
              {i18n.t("app.settings.web.clearCredentials")}
            </button>
          {/if}
        </div>
      </section>
    {:else if tab === "logs"}
      <LogsTab />
    {:else}
      <SettingsTwoTabs
        {tab}
        {snapshot}
        onReload={load}
        onSaved={(msg, next) => {
          if (msg) {
            showNotice(msg, 3000);
          } else if (next) {
            const prevPending = snapshot?.pendingRestart ?? [];
            syncDrafts(next);
            showSaved(next, prevPending);
          } else {
            showSaved();
          }
        }}
        onError={(msg) => (error = msg || null)}
      />
    {/if}
  {/if}
</div>
</div>

{#if addDialog}
  <Modal title={i18n.t("app.settings.providers.addTitle")} onClose={() => (addDialog = null)}>
    {#if addDialog.step === "pick"}
      {@const choices = addableProviders(snapshot?.providers.builtins ?? [], addDialog.query)}
      <input class="input" bind:value={addDialog.query} placeholder={i18n.t("app.settings.providers.searchProviders")} />
      <div class="pick-list">
        {#each choices as p (p.id)}
          <button type="button" class="pick-row" onclick={() => pickProvider(p)}>
            <span class="prov-name">{p.name}</span>
            <span class="muted mono prov-id">{p.id}</span>
            {#if p.auth === "oauth"}<span class="status-pill">OAuth</span>{/if}
          </button>
        {:else}
          <p class="muted">{i18n.t("app.settings.providers.noMatch")}</p>
        {/each}
        <button type="button" class="pick-row pick-custom" onclick={() => addDialog && (addDialog = { ...addDialog, step: "custom" })}>
          <Icon name="add" size={16} />
          <span>{i18n.t("app.settings.providers.customEntry")}</span>
        </button>
      </div>
    {:else if addDialog.step === "key" && addDialog.provider}
      {#if providerDialogError}
        <div class="alert alert-error">{providerDialogError}</div>
      {/if}
      <form
        class="field"
        onsubmit={(e) => {
          e.preventDefault();
          void saveAddedKey();
        }}
      >
        <label for="add-key">{addDialog.provider.name} · <span class="mono">{addDialog.provider.apiKeyEnv}</span></label>
        <input id="add-key" type="password" class="input mono" bind:value={addDialog.key} autocomplete="off" />
      </form>
      <div class="modal-actions">
        <button type="button" class="btn" onclick={() => addDialog && (addDialog = { ...addDialog, step: "pick" })}>{i18n.t("app.settings.providers.back")}</button>
        {#if addDialog.provider.auth === "oauth"}
          {@const id = addDialog.provider.id}
          <button type="button" class="btn" onclick={() => { addDialog = null; void startOAuth(id); }}>
            <Icon name="key" size={15} />
            <span>{i18n.t("app.settings.providers.oauthLogin")}</span>
          </button>
        {/if}
        <button type="button" class="btn btn-primary" disabled={saving || !addDialog.key.trim()} onclick={saveAddedKey}>{i18n.t("app.common.save")}</button>
      </div>
    {:else if addDialog.step === "envOnly" && addDialog.provider}
      <p class="muted">{i18n.t("app.settings.providers.envOnly", { name: addDialog.provider.name })}</p>
      <div class="modal-actions">
        <button type="button" class="btn" onclick={() => addDialog && (addDialog = { ...addDialog, step: "pick" })}>{i18n.t("app.settings.providers.back")}</button>
        <button type="button" class="btn btn-primary" onclick={() => (addDialog = null)}>{i18n.t("app.common.close")}</button>
      </div>
    {:else}
      {#if providerDialogError}
        <div class="alert alert-error">{providerDialogError}</div>
      {/if}
      <div class="form-grid">
        <div class="field">
          <label for="np-id">{i18n.t("app.settings.providers.providerId")}</label>
          <input id="np-id" class="input mono" bind:value={newProvider.id} placeholder="myllm" />
        </div>
        <div class="field">
          <label for="np-api">{i18n.t("app.settings.providers.apiFormat")}</label>
          <select id="np-api" class="input mono" bind:value={newProvider.api}>
            <option value="openai-completions">openai-completions</option>
            <option value="openai-responses">openai-responses</option>
            <option value="anthropic-messages">anthropic-messages</option>
            <option value="google-generative-ai">google-generative-ai</option>
          </select>
        </div>
        <div class="field span-2">
          <label for="np-url">{i18n.t("app.settings.providers.baseUrl")}</label>
          <input id="np-url" class="input mono" bind:value={newProvider.baseUrl} placeholder="https://llm.example.com/v1" />
        </div>
        <div class="field">
          <label for="np-env">{i18n.t("app.settings.providers.apiKeyEnv")}</label>
          <input id="np-env" class="input mono" bind:value={newProvider.apiKeyEnv} placeholder="MYLLM_API_KEY" />
        </div>
        <div class="field">
          <label for="np-sec">{i18n.t("app.settings.providers.setApiKey")}</label>
          <input id="np-sec" type="password" class="input mono" bind:value={newProvider.secret} autocomplete="off" />
        </div>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" onclick={() => addDialog && (addDialog = { ...addDialog, step: "pick" })}>{i18n.t("app.settings.providers.back")}</button>
        <button type="button" class="btn btn-primary" disabled={saving} onclick={addCustomProvider}>
          {i18n.t("app.settings.providers.addProvider")}
        </button>
      </div>
    {/if}
  </Modal>
{/if}

{#if removeTarget}
  {@const p = removeTarget}
  {@const refs = snapshot ? providerReferences(p.id, snapshot.roles.entries, snapshot.providers.models) : []}
  <Modal title={i18n.t("app.settings.providers.removeTitle", { name: p.name })} onClose={() => (removeTarget = null)}>
    <ul class="remove-list">
      {#if p.credentialStored}<li>{i18n.t("app.settings.providers.removeLogout")}</li>{/if}
      {#if p.keySource === "file"}<li>{i18n.t("app.settings.providers.removeKey", { env: p.apiKeyEnv ?? "" })}</li>{/if}
      {#if p.override}<li>{i18n.t("app.settings.providers.removeOverride")}</li>{/if}
      {#if p.keySource === "environment"}<li class="muted">{i18n.t("app.settings.providers.keyFromEnv", { env: p.apiKeyEnv ?? "" })}</li>{/if}
    </ul>
    {#if refs.length > 0}
      <div class="alert alert-warning">{i18n.t("app.settings.providers.stillUsed", { refs: refs.join(", ") })}</div>
    {/if}
    <div class="modal-actions">
      <button type="button" class="btn" onclick={() => (removeTarget = null)}>{i18n.t("app.common.cancel")}</button>
      <button type="button" class="btn btn-danger" disabled={saving} onclick={() => removeProvider(p)}>{i18n.t("app.settings.providers.remove")}</button>
    </div>
  </Modal>
{/if}

{#if acpDialogOpen}
  <Modal title={i18n.t("app.settings.acp.add")} onClose={() => (acpDialogOpen = false)}>
    {#if acpDialogError}
      <div class="alert alert-error">{acpDialogError}</div>
    {/if}
    <div class="form-grid">
      <div class="field">
        <label for="acp-new-name">{i18n.t("app.settings.acp.name")}</label>
        <input id="acp-new-name" class="input mono" bind:value={newAcp.name} placeholder="kiro" />
      </div>
      <div class="field">
        <label for="acp-new-cmd">{i18n.t("app.settings.acp.command")}</label>
        <input id="acp-new-cmd" class="input mono" bind:value={newAcp.command} placeholder="kiro-cli" />
      </div>
      <div class="field span-2">
        <label for="acp-new-args">{i18n.t("app.settings.acp.args")}</label>
        <textarea id="acp-new-args" class="input mono" rows={2} bind:value={newAcp.args}></textarea>
      </div>
      <div class="field">
        <label for="acp-new-cwd">{i18n.t("app.settings.acp.cwd")}</label>
        <input id="acp-new-cwd" class="input mono" bind:value={newAcp.cwd} />
      </div>
      <div class="field">
        <label for="acp-new-env">{i18n.t("app.settings.acp.env")}</label>
        <textarea id="acp-new-env" class="input mono" rows={2} bind:value={newAcp.env}></textarea>
        <span class="muted">{i18n.t("app.settings.acp.envHint")}</span>
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn" onclick={() => (acpDialogOpen = false)}>{i18n.t("app.common.cancel")}</button>
      <button type="button" class="btn btn-primary" disabled={saving} onclick={addAcp}>
        {i18n.t("app.settings.acp.add")}
      </button>
    </div>
  </Modal>
{/if}

{#if a2aDialogOpen}
  <Modal title={i18n.t("app.settings.a2a.add")} onClose={() => (a2aDialogOpen = false)}>
    {#if a2aDialogError}
      <div class="alert alert-error">{a2aDialogError}</div>
    {/if}
    <div class="form-grid">
      <div class="field">
        <label for="a2a-new-name">{i18n.t("app.settings.a2a.name")}</label>
        <input id="a2a-new-name" class="input mono" bind:value={newA2aAgent.name} placeholder="research" />
      </div>
      <div class="field span-2">
        <label for="a2a-new-url">{i18n.t("app.settings.a2a.url")}</label>
        <input id="a2a-new-url" class="input mono" bind:value={newA2aAgent.url} placeholder="https://agent.example.com" />
      </div>
      <div class="field">
        <label for="a2a-new-token">{i18n.t("app.settings.a2a.tokenRef")}</label>
        <input id="a2a-new-token" class="input mono" bind:value={newA2aAgent.tokenRef} placeholder={"${A2A_TOKEN}"} />
        <span class="muted">{i18n.t("app.settings.a2a.tokenHint")}</span>
      </div>
      <div class="field">
        <label for="a2a-new-tokenvalue">{i18n.t("app.settings.a2a.tokenValue")}</label>
        <input id="a2a-new-tokenvalue" type="password" class="input mono" bind:value={newA2aAgent.tokenValue} autocomplete="off" />
      </div>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn" onclick={() => (a2aDialogOpen = false)}>{i18n.t("app.common.cancel")}</button>
      <button type="button" class="btn btn-primary" disabled={saving} onclick={addA2aAgent}>
        {i18n.t("app.settings.a2a.add")}
      </button>
    </div>
  </Modal>
{/if}

{#if oauthState}
  <div class="modal-backdrop">
    <div class="modal-card card" role="dialog" aria-modal="true">
      <div class="modal-head">
        <strong>{i18n.t("app.settings.providers.oauth.title", { provider: oauthState.provider })}</strong>
        <button type="button" class="btn btn-sm" onclick={closeOAuth}>{i18n.t("app.common.close")}</button>
      </div>

      <div class="oauth-events">
        {#each oauthState.events as ev}
          {@const href = extractUrl(ev.text)}
          <div class="oauth-ev">
            <div>{ev.text}</div>
            {#if href}
              <a class="btn btn-sm" href={href} target="_blank" rel="noopener noreferrer">
                {i18n.t("app.settings.providers.oauth.openLink")}
              </a>
            {/if}
          </div>
        {/each}
      </div>

      {#if oauthState.status === "done"}
        <div class="alert alert-ok">{i18n.t("app.settings.providers.oauth.success")}</div>
      {:else if oauthState.status === "cancelled"}
        <div class="alert">{i18n.t("app.common.cancel")}</div>
      {:else if oauthState.status === "error"}
        <div class="alert alert-error">{oauthState.error || i18n.t("app.settings.providers.oauth.failed")}</div>
      {:else if oauthState.pendingPrompt}
        {@const prompt = oauthState.pendingPrompt}
        <div class="oauth-prompt">
          <div class="prompt-msg">{prompt.message}</div>
          {#if prompt.kind === "select" && prompt.options}
            <div class="btn-row">
              {#each prompt.options as opt}
                <button type="button" class="btn btn-sm" onclick={() => answerOAuth(opt.value)}>
                  {opt.label}
                </button>
              {/each}
            </div>
          {:else if prompt.kind === "confirm"}
            <div class="btn-row">
              <button type="button" class="btn btn-primary btn-sm" onclick={() => answerOAuth(true)}>
                {i18n.t("app.common.confirm")}
              </button>
              <button type="button" class="btn btn-sm" onclick={() => answerOAuth(false)}>
                {i18n.t("app.common.cancel")}
              </button>
            </div>
          {:else}
            <form
              class="inline-secret"
              onsubmit={(e) => {
                e.preventDefault();
                void answerOAuth(oauthInput);
              }}
            >
              <input
                type={prompt.kind === "secret" ? "password" : "text"}
                class="input mono"
                placeholder={i18n.t("app.settings.providers.oauth.pasteUrl")}
                bind:value={oauthInput}
                autocomplete="off"
              />
              <button type="submit" class="btn btn-primary btn-sm">
                {i18n.t("app.settings.providers.oauth.submit")}
              </button>
              <button type="button" class="btn btn-sm" onclick={() => answerOAuth(undefined, true)}>
                {i18n.t("app.common.cancel")}
              </button>
            </form>
          {/if}
        </div>
      {:else}
        <p class="muted">{i18n.t("app.common.loading")}</p>
      {/if}
    </div>
  </div>
{/if}

<style>
  .settings-page {
    padding: var(--space-5);
    max-width: 1080px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: var(--space-3);
  }
  .page-head h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
  }
  .saved-pill {
    font-size: 12px;
    padding: 4px 12px;
    border-radius: var(--radius-md);
    background: var(--success-bg);
    color: var(--success);
    font-weight: 500;
    max-width: 100%;
  }
  .restart-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-color: var(--primary);
    background: var(--primary-container);
    color: var(--on-primary-container);
    flex-wrap: wrap;
  }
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
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .appearance-controls {
    display: flex;
    gap: var(--space-5);
    flex-wrap: wrap;
  }
  .control-group {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .field-label {
    font-size: 13px;
    color: var(--text-muted);
  }
  .seg-group {
    display: inline-flex;
    padding: 2px;
    border-radius: var(--radius-pill);
    background: var(--surface-1);
    border: 1px solid var(--border);
  }
  .seg-btn {
    border: none;
    background: transparent;
    padding: 4px 11px;
    border-radius: var(--radius-pill);
    font-size: 13px;
    color: var(--text-muted);
  }
  .seg-btn.active {
    background: var(--primary-container);
    color: var(--on-primary-container);
    font-weight: 500;
  }
  .tab-bar {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
    border-bottom: 1px solid var(--border);
    padding-bottom: var(--space-2);
  }
  .tab-btn {
    border: 1px solid transparent;
    background: transparent;
    padding: 6px 14px;
    border-radius: var(--radius-pill);
    color: var(--text-muted);
    font-weight: 500;
  }
  .tab-btn:hover {
    background: var(--surface-1);
    color: var(--text);
  }
  .tab-btn.active {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .section-head h2 {
    margin: 0;
  }
  .prov-row {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    padding: 10px 12px;
    border-radius: var(--radius-sm);
    background: var(--surface-1);
  }
  .prov-row-main {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .prov-row-text {
    min-width: 0;
  }
  .prov-note {
    font-size: 12px;
    margin-top: 2px;
    overflow-wrap: anywhere;
  }
  .pick-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 50vh;
    overflow-y: auto;
    margin-top: var(--space-2);
  }
  .pick-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    padding: 8px 10px;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    text-align: left;
    cursor: pointer;
  }
  .pick-row:hover {
    background: var(--surface-1);
  }
  .pick-custom {
    margin-top: var(--space-2);
    border-top: 1px solid var(--border);
    border-radius: 0;
    color: var(--primary);
  }
  .remove-list {
    margin: 0 0 var(--space-3);
    padding-left: 1.2em;
  }
  .prov-name {
    font-weight: 600;
  }
  .prov-id {
    font-size: 12px;
  }
  .status-pill {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: var(--surface-2);
    color: var(--text-muted);
  }
  .status-pill.ok {
    background: var(--success-bg);
    color: var(--success);
  }
  .prov-actions,
  .btn-row {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .inline-secret {
    display: flex;
    gap: var(--space-2);
  }
  .inline-secret .input {
    flex: 1;
    min-width: 0;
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
  .field label,
  .field .field-label {
    font-size: 12px;
    color: var(--text-muted);
    font-weight: 500;
  }
  .check-row {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
  }
  .sublist {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .sublist-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 8px 10px;
    border-radius: var(--radius-sm);
    background: var(--surface-1);
  }
  .roles-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .role-row {
    display: grid;
    grid-template-columns: 110px 1fr 1fr;
    gap: var(--space-2);
    align-items: center;
  }
  .role-error {
    grid-column: 1 / -1;
    color: var(--danger);
    font-size: 13px;
  }
  .role-name {
    font-weight: 600;
    font-size: 13px;
  }
  .btn-sm {
    padding: 5px 12px;
    font-size: 13px;
  }
  .oauth-events {
    display: flex;
    flex-direction: column;
    gap: 8px;
    max-height: 200px;
    overflow-y: auto;
  }
  .oauth-ev {
    font-size: 13px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    align-items: flex-start;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .prompt-msg {
    font-weight: 500;
    margin-bottom: 6px;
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
    .role-row {
      grid-template-columns: 1fr;
    }
  }
</style>
