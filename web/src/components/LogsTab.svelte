<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import { apiGet } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import type { Level } from "../../../src/log.ts";
  import type { LogFileInfo, LogSliceResult, ParsedLogLine } from "../../../src/utils/log-file.ts";

  const POLL_MS = 2000;
  const MAX_DISPLAY_LINES = 2000;

  let files = $state<LogFileInfo[]>([]);
  let selectedFile = $state("rho.log");
  let level = $state<"" | Level>("");
  let query = $state("");
  let following = $state(true);
  let loading = $state(true);
  let loadingEarlier = $state(false);
  let error = $state<string | null>(null);
  let lines = $state<ParsedLogLine[]>([]);
  let startOffset = $state(0);
  let endOffset = $state(0);
  let hasMore = $state(false);
  let viewport = $state<HTMLDivElement | null>(null);

  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let polling = false;
  let reqSeq = 0;

  function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  }

  function buildUrl(extra: Record<string, string | number | undefined> = {}): string {
    const params = new URLSearchParams();
    params.set("file", selectedFile);
    if (level) params.set("level", level);
    if (query.trim()) params.set("q", query.trim());
    for (const [k, v] of Object.entries(extra)) {
      if (v !== undefined) params.set(k, String(v));
    }
    return `/api/logs?${params.toString()}`;
  }

  function isNearBottom(): boolean {
    if (!viewport) return true;
    return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 48;
  }

  async function scrollToBottom(): Promise<void> {
    await tick();
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  }

  async function loadInitial(): Promise<void> {
    const seq = ++reqSeq;
    loading = true;
    error = null;
    try {
      const res = await apiGet<LogSliceResult>(buildUrl({ limit: 200 }));
      if (seq !== reqSeq) return;
      files = res.files;
      lines = res.lines;
      startOffset = res.startOffset;
      endOffset = res.endOffset;
      hasMore = res.hasMore;
      await scrollToBottom();
    } catch (e) {
      if (seq !== reqSeq) return;
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      if (seq === reqSeq) loading = false;
    }
  }

  async function loadEarlier(): Promise<void> {
    if (loadingEarlier || !hasMore || startOffset <= 0) return;
    loadingEarlier = true;
    error = null;
    const prevHeight = viewport?.scrollHeight ?? 0;
    const prevTop = viewport?.scrollTop ?? 0;
    try {
      const res = await apiGet<LogSliceResult>(buildUrl({ before: startOffset, limit: 200 }));
      files = res.files;
      lines = [...res.lines, ...lines];
      startOffset = res.startOffset;
      hasMore = res.hasMore;
      await tick();
      if (viewport) {
        viewport.scrollTop = prevTop + (viewport.scrollHeight - prevHeight);
      }
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      loadingEarlier = false;
    }
  }

  async function pollFollow(): Promise<void> {
    if (!following || selectedFile !== "rho.log" || polling || loading) return;
    polling = true;
    const seq = reqSeq;
    const stick = isNearBottom();
    try {
      const res = await apiGet<LogSliceResult>(buildUrl({ after: endOffset, limit: 200 }));
      if (seq !== reqSeq) return;
      files = res.files;
      if (res.rotated) {
        lines = res.lines;
        startOffset = res.startOffset;
        endOffset = res.endOffset;
        hasMore = res.hasMore;
      } else if (res.lines.length > 0) {
        const merged = [...lines, ...res.lines];
        lines = merged.length > MAX_DISPLAY_LINES ? merged.slice(-MAX_DISPLAY_LINES) : merged;
        endOffset = res.endOffset;
      } else if (res.endOffset !== endOffset) {
        endOffset = res.endOffset;
      }
      if (stick && (res.rotated || res.lines.length > 0)) {
        await scrollToBottom();
      }
    } catch {
      // Transient poll errors do not clear the viewer; next poll retries.
    } finally {
      polling = false;
    }
  }

  function onFileChange(nextFile: string): void {
    selectedFile = nextFile;
    if (nextFile !== "rho.log") following = false;
    void loadInitial();
  }

  function onLevelChange(nextLevel: "" | Level): void {
    level = nextLevel;
    void loadInitial();
  }

  function onQueryInput(): void {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      void loadInitial();
    }, 250);
  }

  onMount(() => {
    void loadInitial();
    pollTimer = setInterval(() => {
      void pollFollow();
    }, POLL_MS);
  });

  onDestroy(() => {
    if (pollTimer) clearInterval(pollTimer);
    if (searchTimer) clearTimeout(searchTimer);
  });
</script>

<section class="card section-card logs-card">
  <div class="logs-toolbar">
    <div class="field">
      <label for="log-file">{i18n.t("app.settings.logs.file")}</label>
      <select
        id="log-file"
        class="input mono"
        value={selectedFile}
        onchange={(e) => onFileChange((e.currentTarget as HTMLSelectElement).value)}
      >
        {#if files.length === 0}
          <option value="rho.log">rho.log</option>
        {:else}
          {#each files as f}
            <option value={f.name}>{f.name} ({formatSize(f.size)})</option>
          {/each}
        {/if}
      </select>
    </div>

    <div class="field">
      <label for="log-level">{i18n.t("app.settings.logs.level")}</label>
      <select
        id="log-level"
        class="input"
        value={level}
        onchange={(e) => onLevelChange((e.currentTarget as HTMLSelectElement).value as "" | Level)}
      >
        <option value="">{i18n.t("app.settings.logs.allLevels")}</option>
        <option value="debug">DEBUG+</option>
        <option value="info">INFO+</option>
        <option value="warn">WARN+</option>
        <option value="error">ERROR</option>
      </select>
    </div>

    <div class="field search-field">
      <label for="log-search">{i18n.t("app.settings.logs.search")}</label>
      <input
        id="log-search"
        class="input mono"
        type="search"
        bind:value={query}
        oninput={onQueryInput}
        placeholder={i18n.t("app.settings.logs.searchPlaceholder")}
      />
    </div>

    <div class="toolbar-actions">
      <label class="check-row follow-toggle">
        <input
          type="checkbox"
          bind:checked={following}
          disabled={selectedFile !== "rho.log"}
        />
        <span>{i18n.t("app.settings.logs.follow")}</span>
      </label>
      <button type="button" class="btn btn-sm" onclick={loadInitial} disabled={loading}>
        {i18n.t("app.common.refresh")}
      </button>
    </div>
  </div>

  {#if error}
    <div class="alert alert-error">{error}</div>
  {/if}

  <div class="logs-viewport mono" bind:this={viewport}>
    {#if hasMore}
      <div class="load-earlier-bar">
        <button type="button" class="btn btn-sm" onclick={loadEarlier} disabled={loadingEarlier}>
          {loadingEarlier ? i18n.t("app.common.loading") : i18n.t("app.settings.logs.loadEarlier")}
        </button>
      </div>
    {/if}

    {#if loading && lines.length === 0}
      <div class="logs-empty">{i18n.t("app.common.loading")}</div>
    {:else if lines.length === 0}
      <div class="logs-empty">{i18n.t("app.settings.logs.empty")}</div>
    {:else}
      {#each lines as line, idx (idx)}
        <div class="log-row lvl-{line.level ?? 'plain'}">
          {#if line.ts}
            <span class="log-ts">{line.ts}</span>
          {/if}
          {#if line.level}
            <span class="log-lvl lvl-badge-{line.level}">{line.level.toUpperCase()}</span>
          {/if}
          {#if line.ctx}
            <span class="log-ctx">[{line.ctx}]</span>
          {/if}
          <span class="log-msg">{line.msg}</span>
        </div>
      {/each}
    {/if}
  </div>
</section>

<style>
  .logs-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .logs-toolbar {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    align-items: flex-end;
  }

  .logs-toolbar .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 140px;
  }

  .logs-toolbar .search-field {
    flex: 1 1 220px;
  }

  .toolbar-actions {
    display: flex;
    align-items: center;
    gap: 10px;
    padding-bottom: 4px;
  }

  .follow-toggle {
    margin: 0;
    white-space: nowrap;
  }

  .logs-viewport {
    background: var(--bg-subtle, rgba(0, 0, 0, 0.2));
    border: 1px solid var(--border);
    border-radius: var(--radius-sm, 6px);
    padding: 10px;
    min-height: 320px;
    max-height: 62vh;
    overflow: auto;
    font-size: 12px;
    line-height: 1.5;
  }

  .load-earlier-bar {
    display: flex;
    justify-content: center;
    padding-bottom: 8px;
  }

  .logs-empty {
    color: var(--text-muted);
    padding: 20px;
    text-align: center;
  }

  .log-row {
    display: flex;
    flex-wrap: nowrap;
    gap: 8px;
    padding: 1px 0;
    white-space: pre-wrap;
    word-break: break-word;
  }

  .log-ts {
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .log-lvl {
    flex-shrink: 0;
    font-weight: 600;
    min-width: 44px;
  }

  .lvl-badge-debug {
    color: var(--text-muted);
  }

  .lvl-badge-info {
    color: var(--accent);
  }

  .lvl-badge-warn {
    color: var(--warn, #d97706);
  }

  .lvl-badge-error {
    color: var(--danger, #dc2626);
  }

  .log-ctx {
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .log-msg {
    flex: 1;
    min-width: 0;
  }
</style>
