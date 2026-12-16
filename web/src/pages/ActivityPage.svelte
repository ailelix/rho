<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import Modal from "../components/Modal.svelte";
  import { apiGet, apiPost } from "../lib/api.ts";
  import { formatTokens } from "../lib/format.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { placeLabel } from "../lib/place-label.ts";
  import { RUN_KINDS, type RunKind, type RunRecord, type RunSummary } from "../../../src/store/runs.ts";
  import type { ApprovalRecord } from "../../../src/store/approvals.ts";
  import type { PendingApproval } from "../../../src/approval/service.ts";
  import type { ApprovalChoice } from "../../../src/approval/view.ts";
  import type { RunToolCall } from "../../../src/gateway/history.ts";
  import type { UndoSummary } from "../../../src/undo/store.ts";
  import type { IconName } from "../lib/icons.ts";

  interface ActivityRun extends RunSummary {
    approvals: number;
  }

  interface Pinned {
    running: RunSummary[];
    waiting: { approvals: PendingApproval[]; skipped: RunRecord[] };
    errors: RunRecord[];
  }

  interface DetailUndo extends UndoSummary {
    revertable: boolean;
    why?: string;
  }

  interface RunDetail {
    run: RunSummary;
    approvals: ApprovalRecord[];
    undo: DetailUndo[];
    tools: RunToolCall[];
    sessionId: string | null;
    canStop: boolean;
  }

  type ServerFrame = { type: "activity_run"; run: RunRecord } | { type: "activity_pinned" } | { type: string };

  const KIND_ICON: Record<RunKind, IconName> = {
    chat: "chat",
    cron: "play",
    job: "terminal",
    watch: "shield",
    subagent: "add",
    goal: "shield",
    resume: "refresh",
    peer: "key",
    upkeep: "settings",
  };
  const CHOICES: ApprovalChoice[] = ["once", "session", "always", "deny"];
  const PAGE = 50;
  const AGE_STEPS: { seconds: number; unit: Intl.RelativeTimeFormatUnit }[] = [
    { seconds: 31_557_600, unit: "year" },
    { seconds: 2_629_800, unit: "month" },
    { seconds: 604_800, unit: "week" },
    { seconds: 86_400, unit: "day" },
    { seconds: 3_600, unit: "hour" },
    { seconds: 60, unit: "minute" },
  ];

  let pinned = $state<Pinned | null>(null);
  let runs = $state<ActivityRun[]>([]);
  let loading = $state(true);
  let loadingMore = $state(false);
  let hasMore = $state(false);
  let error = $state<string | null>(null);
  let actionMessage = $state<string | null>(null);
  let selectedKinds = $state<RunKind[]>([]);
  let placeFilter = $state("");
  let entryFilter = $state<string | null>(null);
  let sentinel = $state<HTMLDivElement | null>(null);
  let detailId = $state<string | null>(null);
  let detail = $state<RunDetail | null>(null);
  let detailError = $state<string | null>(null);
  let detailLoading = $state(false);
  let undoMessages = $state<Record<string, string>>({});
  let forceOffered = $state<Record<string, boolean>>({});
  let clock = $state(Date.now());
  let socket: WebSocket | undefined;

  const t = (key: string, vars?: Record<string, string | number>) => i18n.t(`app.activity.${key}`, vars);
  const kindLabel = (kind: string) => t(`kinds.${kind}`);
  const statusLabel = (status: string) => t(`status.${status}`);
  const triggerLabel = (trigger: string) => {
    const key = `triggers.${trigger}`;
    const text = t(key);
    return text === `app.activity.${key}` ? trigger : text;
  };
  const choiceLabel = (choice: ApprovalChoice) => t(`choices.${choice}`);
  const formatCost = (cost: number | null) => {
    if (cost == null) return "—";
    if (cost === 0) return "$0.00";
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    return `$${cost.toFixed(2)}`;
  };
  const formatTime = (ms: number | null | undefined) => (ms == null ? "—" : new Date(ms).toLocaleString(i18n.lang === "zh-CN" ? "zh-CN" : "en-US"));
  const formatDuration = (ms: number) => {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    if (ms < 1000) return "<1s";
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m ${s % 60}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  };
  const elapsed = (startedAt: number) => formatDuration(clock - startedAt);
  let ageFormatter = $derived(new Intl.RelativeTimeFormat(i18n.lang, { numeric: "auto" }));
  const relativeAge = (at: number) => {
    const sec = Math.max(0, clock - at) / 1000;
    for (const step of AGE_STEPS) {
      if (sec >= step.seconds) return ageFormatter.format(-Math.floor(sec / step.seconds), step.unit);
    }
    return ageFormatter.format(0, "second");
  };
  const placeOf = (run: RunRecord) => run.place ?? (run.sessionId ? run.sessionId.slice(0, 8) : "—");
  const placeText = (run: RunRecord) => {
    if (!run.place) return placeOf(run);
    const colon = run.place.indexOf(":");
    const rest = colon >= 0 ? run.place.slice(colon + 1) : "";
    const labeled = rest ? placeLabel(run.place, rest) : "";
    return labeled && labeled !== rest ? labeled : run.place;
  };
  const errorReason = (run: RunRecord) => run.replyHead || statusLabel(run.status);

  function entryFromHash(): string | null {
    if (typeof window === "undefined") return null;
    const query = window.location.hash.split("?")[1] ?? "";
    return new URLSearchParams(query).get("entry");
  }

  async function loadPinned(): Promise<void> {
    try {
      pinned = await apiGet<Pinned>("/api/activity/pinned");
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }

  function params(extra: Record<string, string> = {}): URLSearchParams {
    const q = new URLSearchParams();
    for (const kind of selectedKinds) q.append("kind", kind);
    if (placeFilter.trim()) q.set("place", placeFilter.trim());
    if (entryFilter) q.set("entry", entryFilter);
    for (const [k, v] of Object.entries(extra)) q.set(k, v);
    q.set("limit", String(PAGE));
    return q;
  }

  async function loadRuns(reset = true): Promise<void> {
    if (reset) {
      loading = true;
      error = null;
      runs = [];
      hasMore = false;
    }
    try {
      const extra: Record<string, string> = reset || runs.length === 0 ? {} : { before: String(runs[runs.length - 1]!.startedAt) };
      const res = await apiGet<{ runs: ActivityRun[] }>(`/api/activity?${params(extra)}`);
      runs = reset ? res.runs : mergeRuns(runs, res.runs);
      hasMore = res.runs.length === PAGE;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    } finally {
      loading = false;
      loadingMore = false;
    }
  }

  function mergeRuns(current: ActivityRun[], next: ActivityRun[]): ActivityRun[] {
    const seen = new Set(current.map((r) => r.id));
    return [...current, ...next.filter((r) => !seen.has(r.id))];
  }

  async function loadMore(): Promise<void> {
    if (loadingMore || !hasMore) return;
    loadingMore = true;
    await loadRuns(false);
  }

  function toggleKind(kind: RunKind): void {
    selectedKinds = selectedKinds.includes(kind) ? selectedKinds.filter((k) => k !== kind) : [...selectedKinds, kind];
    void loadRuns();
  }

  function clearEntryFilter(): void {
    entryFilter = null;
    if (typeof window !== "undefined") history.replaceState(null, "", "#/activity");
    void loadRuns();
  }

  function syncHash(): void {
    const next = entryFromHash();
    if (next === entryFilter) return;
    entryFilter = next;
    void loadRuns();
  }

  async function refreshRunSummary(id: string): Promise<void> {
    try {
      const data = await apiGet<RunDetail>(`/api/activity/runs/${encodeURIComponent(id)}`);
      const idx = runs.findIndex((r) => r.id === id);
      if (idx >= 0) runs = runs.map((r) => (r.id === id ? { ...data.run, approvals: r.approvals } : r));
      else runs = [{ ...data.run, approvals: data.approvals.length }, ...runs];
      if (detailId === id) detail = data;
    } catch {
      // A deleted or filtered-away run needs no row.
    }
  }

  function onFrame(frame: ServerFrame): void {
    if (frame.type === "activity_pinned") { void loadPinned(); return; }
    if (frame.type !== "activity_run" || !("run" in frame)) return;
    const run = frame.run;
    void loadPinned();
    void refreshRunSummary(run.id);
  }

  function connectLive(): void {
    if (typeof window === "undefined") return;
    const proto = window.location.protocol === "https:" ? "wss" : "ws";
    socket = new WebSocket(`${proto}://${window.location.host}/ws`);
    socket.addEventListener("message", (ev) => {
      try {
        onFrame(JSON.parse(String(ev.data)) as ServerFrame);
      } catch {
        // A malformed frame is not Activity's.
      }
    });
  }

  async function stopRun(id: string): Promise<void> {
    try {
      const res = await apiPost<{ ok: boolean; text?: string }>(`/api/activity/runs/${encodeURIComponent(id)}/stop`, {});
      actionMessage = res.text ?? t("actions.stopped");
      await loadPinned();
      await refreshRunSummary(id);
    } catch (e) {
      actionMessage = e instanceof Error ? e.message : t("actions.failed");
    }
  }

  async function answer(id: string, choice: ApprovalChoice): Promise<void> {
    try {
      await apiPost(`/api/activity/approvals/${encodeURIComponent(id)}`, { choice });
      actionMessage = t("actions.answered");
      await loadPinned();
      if (detail) await openDetail(detail.run.id);
    } catch (e) {
      actionMessage = e instanceof Error ? e.message : t("actions.failed");
    }
  }

  async function dismissSkipped(id: string): Promise<void> {
    try {
      await apiPost(`/api/activity/runs/${encodeURIComponent(id)}/dismiss-skipped`, {});
      actionMessage = t("actions.dismissed");
      await loadPinned();
    } catch (e) {
      actionMessage = e instanceof Error ? e.message : t("actions.failed");
    }
  }

  async function dismissError(id: string): Promise<void> {
    try {
      await apiPost(`/api/activity/runs/${encodeURIComponent(id)}/dismiss-error`, {});
      actionMessage = t("actions.dismissed");
      await loadPinned();
    } catch (e) {
      actionMessage = e instanceof Error ? e.message : t("actions.failed");
    }
  }

  async function dismissAllErrors(): Promise<void> {
    try {
      await apiPost("/api/activity/errors/dismiss-all", { ids: (pinned?.errors ?? []).map((r) => r.id) });
      actionMessage = t("actions.dismissed");
      await loadPinned();
    } catch (e) {
      actionMessage = e instanceof Error ? e.message : t("actions.failed");
    }
  }

  async function openDetail(id: string): Promise<void> {
    detailId = id;
    detailLoading = true;
    detailError = null;
    undoMessages = {};
    forceOffered = {};
    try {
      detail = await apiGet<RunDetail>(`/api/activity/runs/${encodeURIComponent(id)}`);
    } catch (e) {
      detailError = e instanceof Error ? e.message : String(e);
    } finally {
      detailLoading = false;
    }
  }

  function closeDetail(): void {
    detailId = null;
    detail = null;
    detailError = null;
  }

  async function undoRecord(id: string, force = false): Promise<void> {
    try {
      const res = await apiPost<{ ok: boolean; text: string }>(`/api/activity/undo/${encodeURIComponent(id)}`, { force });
      undoMessages = { ...undoMessages, [id]: res.text };
      if (res.ok) {
        actionMessage = t("actions.undone");
        if (detail) detail = { ...detail, undo: detail.undo.filter((r) => r.id !== id) };
        await loadPinned();
      } else {
        forceOffered = { ...forceOffered, [id]: true };
      }
    } catch (e) {
      undoMessages = { ...undoMessages, [id]: e instanceof Error ? e.message : t("actions.failed") };
    }
  }

  async function openSession(sessionId: string): Promise<void> {
    try {
      await apiPost("/api/sessions/load", { target: sessionId });
      window.location.hash = "#/chat";
    } catch (e) {
      actionMessage = e instanceof Error ? e.message : t("actions.failed");
    }
  }

  onMount(() => {
    entryFilter = entryFromHash();
    void loadPinned();
    void loadRuns();
    connectLive();
    window.addEventListener("hashchange", syncHash);
    const ticker = setInterval(() => { clock = Date.now(); }, 1000);
    return () => {
      window.removeEventListener("hashchange", syncHash);
      clearInterval(ticker);
      socket?.close();
    };
  });

  onDestroy(() => {
    socket?.close();
  });

  $effect(() => {
    if (!sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries[0]?.isIntersecting && hasMore && !loadingMore && !loading) void loadMore();
    });
    observer.observe(sentinel);
    return () => observer.disconnect();
  });
</script>

<div class="page-scroll">
  <div class="activity-page">
    <header class="page-head">
      <h1>{t("title")}</h1>
      <button type="button" class="btn btn-sm" onclick={() => { void loadPinned(); void loadRuns(); }}>
        <Icon name="refresh" size={14} />
        <span>{i18n.t("app.common.refresh")}</span>
      </button>
    </header>

    {#if error}
      <div class="alert alert-error">{error}</div>
    {/if}
    {#if actionMessage}
      <div class="alert">{actionMessage}</div>
    {/if}

    {#if pinned && pinned.errors.length > 0}
      <section class="card pinned-card errors-card" aria-label={t("errors.title")}>
        <div class="pinned-head">
          <div class="errors-title">
            <h2>{t("errors.title")}</h2>
            <span class="pill error-pill">{pinned.errors.length}</span>
          </div>
          <button type="button" class="btn btn-sm" onclick={dismissAllErrors}>
            {t("errors.dismissAll")}
          </button>
        </div>
        {#each pinned.errors as run (run.id)}
          <div class="pinned-row error-row" title={errorReason(run)}>
            <span class="kind-icon error-kind-icon"><Icon name={KIND_ICON[run.kind]} size={16} /></span>
            <div class="error-main">
              <div class="error-what">
                <span class="strong">{placeText(run)}</span>
                <span class="muted mono sub">{kindLabel(run.kind)} · {triggerLabel(run.trigger)} · {relativeAge(run.startedAt)}</span>
              </div>
              <div class="error-reason">{errorReason(run)}</div>
            </div>
            <div class="error-actions">
              <button type="button" class="btn btn-sm" onclick={() => openDetail(run.id)}>
                {t("errors.open")}
              </button>
              <button type="button" class="btn btn-sm" onclick={() => dismissError(run.id)}>
                {t("errors.dismiss")}
              </button>
            </div>
          </div>
        {/each}
      </section>
    {/if}

    <section class="card pinned-card">
      <div class="pinned-head">
        <h2>{t("pinned.waiting")}</h2>
        <span class="pill">{(pinned?.waiting.approvals.length ?? 0) + (pinned?.waiting.skipped.length ?? 0)}</span>
      </div>
      {#if pinned && pinned.waiting.approvals.length > 0}
        <div class="waiting-group">
          <div class="muted sub strong">{t("pinned.approvals")}</div>
          {#each pinned.waiting.approvals as prompt (prompt.id)}
            <div class="prompt">
              <div class="mono sub"><strong>{prompt.tool}</strong> · {prompt.from ? `⏰ ${prompt.from}` : prompt.place}</div>
              <div class="prompt-detail">{prompt.detail}</div>
              {#if prompt.escalated}<div class="muted sub">{prompt.escalated}</div>{/if}
              <div class="btn-row">
                {#each prompt.choices as choice}
                  <button type="button" class="btn btn-sm" onclick={() => answer(prompt.id, choice)}>
                    {choiceLabel(choice)}
                  </button>
                {/each}
              </div>
            </div>
          {/each}
        </div>
      {/if}
      {#if pinned && pinned.waiting.skipped.length > 0}
        <div class="waiting-group">
          <div class="muted sub strong">{t("pinned.skipped")}</div>
          {#each pinned.waiting.skipped as run (run.id)}
            <div class="prompt">
              <button type="button" class="row-main" onclick={() => openDetail(run.id)}>
                <span class="strong">{placeOf(run)}</span>
                <span class="muted mono sub">{kindLabel(run.kind)} · {formatTime(run.startedAt)}</span>
              </button>
              {#each run.skipped as step}
                <div class="mono sub skipped-step">- {step.tool}: {step.detail}</div>
              {/each}
              <div class="btn-row">
                <button type="button" class="btn btn-sm" onclick={() => dismissSkipped(run.id)}>
                  {t("pinned.dismiss")}
                </button>
              </div>
            </div>
          {/each}
        </div>
      {/if}
      {#if !pinned || (pinned.waiting.approvals.length === 0 && pinned.waiting.skipped.length === 0)}
        <p class="muted">{t("pinned.nothingWaiting")}</p>
      {/if}
    </section>

    {#if !pinned || pinned.running.length === 0}
      <p class="muted running-empty">{t("pinned.nothingRunning")}</p>
    {:else}
      <section class="card pinned-card running-card">
        <div class="pinned-head">
          <h2>{t("pinned.running")}</h2>
          <span class="pill">{pinned.running.length}</span>
        </div>
        {#each pinned.running as run (run.id)}
          <div class="pinned-row">
            <span class="kind-icon"><Icon name={KIND_ICON[run.kind]} size={16} /></span>
            <button type="button" class="row-main" onclick={() => openDetail(run.id)}>
              <span class="strong">{placeOf(run)}</span>
              <span class="muted mono sub">{kindLabel(run.kind)} · {triggerLabel(run.trigger)} · {elapsed(run.startedAt)}</span>
            </button>
            <button type="button" class="btn btn-sm" onclick={() => stopRun(run.id)}>
              {t("pinned.stop")}
            </button>
          </div>
        {/each}
      </section>
    {/if}

    <section class="card timeline">
      <div class="pinned-head">
        <h2 class="timeline-title">{t("timeline.title")}</h2>
        {#if entryFilter}
          <span class="pill entry-pill">
            {t("timeline.entryFilter")}: <span class="mono">{entryFilter.slice(0, 8)}</span>
            <button type="button" class="icon-btn" aria-label={i18n.t("app.common.close")} onclick={clearEntryFilter}>
              <Icon name="close" size={12} />
            </button>
          </span>
        {/if}
      </div>

      <div class="filters">
        <div class="kind-filters" role="group" aria-label={t("filters.kinds")}>
          {#each RUN_KINDS as kind}
            <button
              type="button"
              class="seg-btn"
              class:active={selectedKinds.includes(kind)}
              onclick={() => toggleKind(kind)}
            >
              {kindLabel(kind)}
            </button>
          {/each}
        </div>
        <input
          class="input place-filter"
          bind:value={placeFilter}
          placeholder={t("filters.placePlaceholder")}
          aria-label={t("filters.place")}
          onchange={() => loadRuns()}
        />
      </div>

      {#if loading}
        <p class="muted">{i18n.t("app.common.loading")}</p>
      {:else if runs.length === 0}
        <p class="muted">{t("timeline.empty")}</p>
      {:else}
        <div class="run-list">
          {#each runs as run (run.id)}
            <button type="button" class="run-row" onclick={() => openDetail(run.id)}>
              <span class="kind-icon"><Icon name={KIND_ICON[run.kind]} size={16} /></span>
              <span class="run-main">
                <span class="run-top">
                  <span class="run-place">{placeOf(run)}</span>
                  <span class="muted mono sub">{kindLabel(run.kind)} · {triggerLabel(run.trigger)}</span>
                  <span class="pill status-{run.status}">{statusLabel(run.status)}</span>
                </span>
                <span class="muted sub run-meta">
                  {formatTime(run.startedAt)} · {formatDuration((run.endedAt ?? clock) - run.startedAt)}
                  · {t("row.turns", { count: run.turns ?? 0 })}
                  · {t("row.tokens", { tokens: formatTokens(run.tokens) })}
                  · {formatCost(run.cost)}
                </span>
                {#if run.replyHead}<span class="reply-head">{run.replyHead}</span>{/if}
                {#if run.approvals > 0 || run.skippedCount > 0}
                  <span class="badges">
                    {#if run.approvals > 0}<span class="pill">{t("row.approvals", { count: run.approvals })}</span>{/if}
                    {#if run.skippedCount > 0}<span class="pill warn">{t("row.skipped", { count: run.skippedCount })}</span>{/if}
                  </span>
                {/if}
              </span>
            </button>
          {/each}
        </div>
        <div bind:this={sentinel} class="sentinel">
          {#if loadingMore}<span class="muted">{i18n.t("app.common.loading")}</span>
          {:else if hasMore}<span class="muted">{t("timeline.loadMore")}</span>
          {:else}<span class="muted">{t("timeline.end")}</span>{/if}
        </div>
      {/if}
    </section>
  </div>
</div>

{#if detailId}
  <Modal title={t("detail.title")} onClose={closeDetail} extraClass="detail-modal">
    {#if detailLoading}
      <p class="muted">{i18n.t("app.common.loading")}</p>
    {:else if detailError}
      <div class="alert alert-error">{detailError}</div>
    {:else if detail}
      <div class="detail-grid">
        <div><span class="muted">{t("detail.kind")}</span><div>{kindLabel(detail.run.kind)}</div></div>
        <div><span class="muted">{t("detail.status")}</span><div>{statusLabel(detail.run.status)}</div></div>
        <div><span class="muted">{t("detail.trigger")}</span><div>{triggerLabel(detail.run.trigger)}</div></div>
        <div><span class="muted">{t("detail.place")}</span><div class="mono">{detail.run.place ?? "—"}</div></div>
        <div><span class="muted">{t("detail.started")}</span><div>{formatTime(detail.run.startedAt)}</div></div>
        <div><span class="muted">{t("detail.duration")}</span><div>{formatDuration((detail.run.endedAt ?? clock) - detail.run.startedAt)}</div></div>
        <div><span class="muted">{t("detail.turns")}</span><div>{detail.run.turns ?? 0}</div></div>
        <div><span class="muted">{t("detail.tokens")}</span><div>{formatTokens(detail.run.tokens)}</div></div>
        <div><span class="muted">{t("detail.cost")}</span><div>{formatCost(detail.run.cost)}</div></div>
      </div>

      <div class="btn-row detail-actions">
        {#if detail.canStop}
          <button type="button" class="btn btn-sm" onclick={() => stopRun(detail!.run.id)}>{t("pinned.stop")}</button>
        {/if}
        {#if detail.sessionId}
          <button type="button" class="btn btn-sm" onclick={() => openSession(detail!.sessionId!)}>{t("detail.openSession")}</button>
        {/if}
      </div>

      <h3>{t("detail.tools")}</h3>
      {#if detail.tools.length === 0}
        <p class="muted">{t("detail.noTools")}</p>
      {:else}
        <div class="detail-list">
          {#each detail.tools as call}
            <div class="detail-item">
              <div class="mono strong">{call.tool}</div>
              <div class="muted sub mono">{t("detail.args")}: {call.argsHead}</div>
              {#if call.resultHead !== undefined}
                <div class="muted sub mono" class:error-text={call.isError}>{t("detail.result")}: {call.resultHead}</div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}

      <h3>{t("detail.approvals")}</h3>
      {#if detail.approvals.length === 0}
        <p class="muted">{t("detail.noApprovals")}</p>
      {:else}
        <div class="detail-list">
          {#each detail.approvals as rec}
            <div class="detail-item">
              <div class="run-top">
                <span class="mono strong">{rec.tool}</span>
                <span class="pill">{rec.outcome}</span>
                <span class="muted sub">{t("detail.decidedBy")}: {t(`deciders.${rec.decidedBy}`)}</span>
              </div>
              <div class="muted sub mono">{rec.detail}</div>
              {#if rec.reason}<div class="muted sub">{t("detail.reason")}: {rec.reason}</div>{/if}
            </div>
          {/each}
        </div>
      {/if}

      <h3>{t("detail.skipped")}</h3>
      {#if detail.run.skipped.length === 0}
        <p class="muted">{t("detail.noSkipped")}</p>
      {:else}
        <div class="detail-list">
          {#each detail.run.skipped as step}
            <div class="detail-item mono sub">- {step.tool}: {step.detail}</div>
          {/each}
        </div>
      {/if}

      <h3>{t("detail.undo")}</h3>
      {#if detail.undo.length === 0}
        <p class="muted">{t("detail.noUndo")}</p>
      {:else}
        <div class="detail-list">
          {#each detail.undo as rec (rec.id)}
            <div class="detail-item">
              <div class="mono sub">{rec.path}</div>
              {#if !rec.revertable}<div class="muted sub">{rec.why}</div>{/if}
              {#if undoMessages[rec.id]}<div class="muted sub">{undoMessages[rec.id]}</div>{/if}
              <div class="btn-row">
                <button type="button" class="btn btn-sm" onclick={() => undoRecord(rec.id)}>{t("detail.undoAction")}</button>
                {#if forceOffered[rec.id]}
                  <button type="button" class="btn btn-sm btn-primary" onclick={() => undoRecord(rec.id, true)}>{t("detail.force")}</button>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    {/if}
  </Modal>
{/if}

<style>
  .activity-page {
    padding: var(--space-4);
    max-width: 1100px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .pinned-card {
    /* A grid item never shrinks below its content by default; a long skipped step would push the card wider. */
    min-width: 0;
    padding: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .errors-card {
    background: var(--danger-bg);
    border-color: var(--danger);
  }
  .errors-title {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  .errors-title h2 {
    color: var(--danger);
  }
  .error-pill {
    background: var(--surface);
    color: var(--danger);
  }
  .error-row {
    border-top-color: color-mix(in srgb, var(--danger) 25%, transparent);
    flex-wrap: wrap;
  }
  .error-kind-icon {
    background: var(--surface);
    color: var(--danger);
  }
  .error-main {
    flex: 1 1 200px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .error-what {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
  }
  .error-reason {
    font-size: 13px;
    color: var(--danger);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .error-actions {
    display: flex;
    gap: var(--space-2);
    flex-shrink: 0;
  }
  .running-empty {
    margin: 0;
    font-size: 13px;
  }
  .pinned-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .pinned-head h2 {
    margin: 0;
    font-size: 15px;
  }
  .pinned-row,
  .prompt {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: 8px 0;
    border-top: 1px solid var(--border);
  }
  .prompt {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: 5px;
  }
  .waiting-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .prompt-detail {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    font-size: 13px;
  }
  .skipped-step {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .row-main {
    border: none;
    background: transparent;
    padding: 0;
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 2px;
    text-align: left;
    flex: 1;
    min-width: 0;
  }
  .kind-icon {
    width: 28px;
    height: 28px;
    border-radius: var(--radius-pill);
    background: var(--surface-1);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .timeline {
    padding: var(--space-3);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .timeline .timeline-title {
    font-size: 13px;
    font-weight: 500;
    color: var(--text-muted);
  }
  .timeline .run-row {
    color: var(--text-muted);
  }
  .timeline .kind-icon {
    opacity: 0.8;
  }
  .filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .kind-filters {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  /* Svelte scopes styles per component: the Settings and Stats pages' .seg-btn never reached this page. */
  .seg-btn {
    border: 1px solid var(--border);
    background: transparent;
    border-radius: var(--radius-pill);
    padding: 4px 12px;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-muted);
    cursor: pointer;
  }
  .seg-btn.active {
    background: var(--primary-container);
    border-color: transparent;
    color: var(--on-primary-container);
  }
  .place-filter {
    max-width: 240px;
  }
  .run-list {
    display: flex;
    flex-direction: column;
  }
  .run-row {
    border: none;
    border-top: 1px solid var(--border);
    background: transparent;
    padding: 10px 4px;
    display: flex;
    gap: var(--space-2);
    text-align: left;
    align-items: flex-start;
    color: inherit;
  }
  .run-row:hover {
    background: var(--surface-1);
  }
  .run-main {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    flex: 1;
  }
  .run-top {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .run-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .reply-head {
    color: var(--text-muted);
    font-size: 13px;
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    word-break: break-word;
  }
  .badges {
    display: flex;
    gap: 4px;
    flex-wrap: wrap;
  }
  .sentinel {
    padding: 10px;
    text-align: center;
    font-size: 12px;
  }
  .entry-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .icon-btn {
    border: none;
    background: transparent;
    padding: 0;
    display: inline-flex;
    color: inherit;
  }
  .sub {
    font-size: 12px;
  }
  .strong {
    font-weight: 600;
  }
  .detail-modal {
    max-width: 760px;
    max-height: 85vh;
    overflow-y: auto;
  }
  .detail-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
    gap: var(--space-2);
    font-size: 13px;
  }
  .detail-actions {
    margin: var(--space-3) 0;
  }
  .detail-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .detail-item {
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    word-break: break-word;
  }
  .error-text {
    color: var(--danger, #b3261e);
  }
  .status-running {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
</style>
