<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import { setLeaveGuard } from "../lib/leave-guard.ts";
  import Icon from "../components/Icon.svelte";
  import RichText from "../components/RichText.svelte";
  import { apiDelete, apiGet, apiPost, apiPut } from "../lib/api.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { appliedNotice, capPercent, coreFiles, sameItem, type MemoryItem } from "../lib/memory-page.ts";

  type CoreName = "memory" | "user" | "soul";

  interface MemoryFileView {
    content: string;
    bytes: number;
    maxBytes: number;
    overLimit: boolean;
    mtimeMs: number | null;
    error?: string;
  }

  interface CronEntryView {
    paused: boolean;
    schedule: { kind: "cron"; expr: string } | { kind: "once"; at: number } | { kind: "webhook" };
  }

  interface CronTriggerView {
    at: number;
    status: string;
    output: string;
  }

  interface MemoryDataView {
    memoryEnabled: boolean;
    files: Record<CoreName, MemoryFileView>;
    noteMaxBytes: number;
    upkeep: { entry: CronEntryView | null; lastTrigger: CronTriggerView | null };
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

  const encoder = new TextEncoder();
  const utf8Bytes = (s: string) => encoder.encode(s).length;
  const AGE_STEPS: { seconds: number; unit: Intl.RelativeTimeFormatUnit }[] = [
    { seconds: 31_557_600, unit: "year" },
    { seconds: 2_629_800, unit: "month" },
    { seconds: 604_800, unit: "week" },
    { seconds: 86_400, unit: "day" },
    { seconds: 3_600, unit: "hour" },
    { seconds: 60, unit: "minute" },
  ];

  let memoryData = $state<MemoryDataView | null>(null);
  let notesList = $state<MemoryNoteSummary[]>([]);
  let selected = $state<MemoryItem | null>(null);
  let selectedNote = $state<MemoryNoteSummary | null>(null);
  let activeNote = $state<MemoryNoteDetail | null>(null);
  let draft = $state("");
  let savedContent = $state("");
  let editing = $state(false);
  let noteIsNew = $state(false);
  let readerOpen = $state(false);
  let loading = $state(true);
  let noteLoading = $state(false);
  let busy = $state(false);
  let upkeepRunning = $state(false);
  let error = $state<string | null>(null);
  let notice = $state<string | null>(null);
  let noteQuery = $state("");
  let newNoteOpen = $state(false);
  let newNoteSlug = $state("");
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let noteRequest = 0;
  let searchRequest = 0;

  let currentFile = $derived.by((): MemoryFileView | null => {
    if (!memoryData || selected?.kind !== "file") return null;
    return memoryData.files[selected.name];
  });
  let currentMax = $derived(selected?.kind === "note" ? memoryData?.noteMaxBytes ?? 2048 : currentFile?.maxBytes ?? 0);
  let usedBytes = $derived.by(() => {
    if (editing) return utf8Bytes(draft);
    if (selected?.kind === "file") return currentFile?.bytes ?? 0;
    if (selectedNote) return selectedNote.bytes;
    return activeNote ? utf8Bytes(activeNote.content) : 0;
  });
  let overLimit = $derived.by(() => {
    if (currentMax <= 0) return false;
    if (usedBytes > currentMax) return true;
    return !editing && selected?.kind === "file" && Boolean(currentFile?.overLimit);
  });
  let dirty = $derived(editing && draft !== savedContent);
  let currentMtime = $derived(selected?.kind === "file" ? currentFile?.mtimeMs ?? null : selectedNote?.mtimeMs ?? null);
  let ageFormatter = $derived(new Intl.RelativeTimeFormat(i18n.lang, { numeric: "auto" }));
  let dateFormatter = $derived(new Intl.DateTimeFormat(i18n.lang, { dateStyle: "medium", timeStyle: "short" }));

  function errorMessage(e: unknown): string {
    return e instanceof Error ? e.message : i18n.t("app.common.error");
  }

  function showNotice(message: string): void {
    if (noticeTimer) clearTimeout(noticeTimer);
    notice = message;
    noticeTimer = setTimeout(() => {
      if (notice === message) notice = null;
    }, 4000);
  }

  function filename(name: CoreName): string {
    return name === "memory" ? "MEMORY.md" : name === "user" ? "USER.md" : "SOUL.md";
  }

  function formatTime(mtimeMs: number | null): string {
    return mtimeMs === null ? "—" : dateFormatter.format(new Date(mtimeMs));
  }

  function relativeAge(mtimeMs: number): string {
    const elapsed = Math.max(0, Date.now() - mtimeMs) / 1000;
    for (const step of AGE_STEPS) {
      if (elapsed >= step.seconds) return ageFormatter.format(-Math.floor(elapsed / step.seconds), step.unit);
    }
    return ageFormatter.format(0, "second");
  }

  function noteParts(content: string): { body: string; title: string; keywords: string[] } {
    const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    const body = match ? content.slice(match[0].length) : content;
    let keywords: string[] = [];
    if (match) {
      const fmLines = match[1]!.split(/\r?\n/);
      for (let i = 0; i < fmLines.length; i++) {
        const kw = /^keywords\s*:(.*)$/.exec(fmLines[i]!);
        if (!kw) continue;
        let rest = kw[1]!.trim();
        if (rest.startsWith("[")) {
          while (!rest.endsWith("]") && i + 1 < fmLines.length) {
            rest += ` ${fmLines[++i]!.trim()}`;
          }
          if (rest.endsWith("]")) {
            keywords = rest.slice(1, -1).split(",").map((w) => w.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
          }
        } else if (rest === "") {
          for (let j = i + 1; j < fmLines.length; j++) {
            const line = fmLines[j]!;
            if (!line.trim()) continue;
            const item = /^\s*-\s*(.*)$/.exec(line);
            if (!item) break;
            const val = item[1]!.trim().replace(/^(["'])(.*)\1$/, "$2");
            if (val) keywords.push(val);
          }
        }
        break;
      }
    }
    return { body, title: body.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "", keywords };
  }

  function sortNotes(notes: MemoryNoteSummary[]): MemoryNoteSummary[] {
    return [...notes].sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async function loadNotes(): Promise<void> {
    const request = ++searchRequest;
    try {
      const res = await apiGet<{ notes: MemoryNoteSummary[] }>(`/api/memory/notes?q=${encodeURIComponent(noteQuery)}`);
      if (request !== searchRequest) return;
      notesList = sortNotes(res.notes);
      const current = selected;
      if (current?.kind === "note" && !noteIsNew) {
        selectedNote = notesList.find((n) => n.slug === current.slug) ?? selectedNote;
      }
    } catch (e) {
      if (request === searchRequest) error = errorMessage(e);
    }
  }

  function queueNoteSearch(): void {
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadNotes(), 150);
  }

  async function selectItem(next: MemoryItem, meta?: MemoryNoteSummary, showReader = true): Promise<void> {
    selected = next;
    readerOpen = showReader;
    editing = false;
    noteIsNew = false;
    activeNote = null;
    selectedNote = null;
    newNoteOpen = false;
    error = null;
    if (next.kind === "file") {
      const content = memoryData?.files[next.name].content ?? "";
      draft = content;
      savedContent = content;
      return;
    }

    selectedNote = meta ?? notesList.find((n) => n.slug === next.slug) ?? null;
    const request = ++noteRequest;
    noteLoading = true;
    try {
      const detail = await apiGet<MemoryNoteDetail>(`/api/memory/notes/${encodeURIComponent(next.slug)}`);
      if (request !== noteRequest || !sameItem(selected, next)) return;
      activeNote = detail;
      draft = detail.content;
      savedContent = detail.content;
    } catch (e) {
      if (request === noteRequest) error = errorMessage(e);
    } finally {
      if (request === noteRequest) noteLoading = false;
    }
  }

  function requestItem(next: MemoryItem, meta?: MemoryNoteSummary): void {
    if (sameItem(selected, next)) {
      readerOpen = true;
      return;
    }
    if (dirty && !confirm(i18n.t("app.memory.unsavedChangesConfirm"))) return;
    void selectItem(next, meta);
  }

  function beginEdit(): void {
    if (selected?.kind === "file" && currentFile?.error) return;
    if (selected?.kind === "file") {
      draft = currentFile?.content ?? "";
      savedContent = draft;
    } else if (activeNote) {
      draft = activeNote.content;
      savedContent = draft;
    } else {
      return;
    }
    editing = true;
  }

  function cancelEdit(): void {
    editing = false;
    draft = savedContent;
    if (noteIsNew) {
      selected = null;
      selectedNote = null;
      activeNote = null;
      noteIsNew = false;
      readerOpen = false;
      draft = "";
      savedContent = "";
    }
  }

  function startNewNote(): void {
    const slug = newNoteSlug.trim();
    if (!slug || (dirty && !confirm(i18n.t("app.memory.unsavedChangesConfirm")))) return;
    const content = `---\nkeywords: [${slug}]\n---\n# ${slug}\n\n`;
    selected = { kind: "note", slug };
    selectedNote = { slug, title: slug, keywords: [slug], bytes: utf8Bytes(content), mtimeMs: Date.now() };
    activeNote = { slug, content: "", links: [], backlinks: [] };
    draft = content;
    savedContent = "";
    noteIsNew = true;
    editing = true;
    readerOpen = true;
    newNoteOpen = false;
    newNoteSlug = "";
    error = null;
  }

  async function saveSelected(): Promise<void> {
    if (!selected || overLimit) return;
    const item = selected;
    busy = true;
    error = null;
    try {
      if (item.kind === "file") {
        const res = await apiPut<MemoryDataView & { applied: number }>(`/api/memory/${item.name}`, { content: draft });
        memoryData = res;
        savedContent = res.files[item.name].content;
        draft = savedContent;
        editing = false;
        const message = appliedNotice(res.applied);
        showNotice(i18n.t(message.key, message.params));
      } else {
        const saved = await apiPut<MemoryNoteDetail>(`/api/memory/notes/${encodeURIComponent(item.slug)}`, { content: draft });
        activeNote = saved;
        savedContent = saved.content;
        draft = saved.content;
        noteIsNew = false;
        editing = false;
        const parsed = noteParts(saved.content);
        selectedNote = {
          slug: item.slug,
          title: parsed.title || item.slug,
          keywords: parsed.keywords,
          bytes: utf8Bytes(saved.content),
          mtimeMs: Date.now(),
        };
        await loadNotes();
        showNotice(i18n.t("app.common.saved"));
      }
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  async function deleteNote(): Promise<void> {
    if (selected?.kind !== "note") return;
    if (noteIsNew) {
      cancelEdit();
      return;
    }
    if (!confirm(i18n.t("app.memory.deleteNoteConfirm", { slug: selected.slug }))) return;
    const slug = selected.slug;
    busy = true;
    error = null;
    try {
      await apiDelete(`/api/memory/notes/${encodeURIComponent(slug)}`);
      selected = null;
      selectedNote = null;
      activeNote = null;
      editing = false;
      readerOpen = false;
      await loadNotes();
      showNotice(i18n.t("app.common.saved"));
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  async function refreshMemory(): Promise<void> {
    const res = await apiGet<MemoryDataView>("/api/memory");
    memoryData = res;
    if (selected?.kind === "file" && !editing) {
      const content = res.files[selected.name].content;
      draft = content;
      savedContent = content;
    }
  }

  async function runUpkeepNow(): Promise<void> {
    upkeepRunning = true;
    error = null;
    try {
      await apiPost("/api/memory/upkeep/run");
      await refreshMemory();
      showNotice(i18n.t("app.common.saved"));
    } catch (e) {
      error = errorMessage(e);
    } finally {
      upkeepRunning = false;
    }
  }

  async function enableUpkeep(): Promise<void> {
    busy = true;
    error = null;
    try {
      memoryData = await apiPost<MemoryDataView>("/api/memory/upkeep/enable");
      showNotice(i18n.t("app.common.saved"));
    } catch (e) {
      error = errorMessage(e);
    } finally {
      busy = false;
    }
  }

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      memoryData = await apiGet<MemoryDataView>("/api/memory");
      const first = coreFiles(memoryData.memoryEnabled)[0]!;
      await selectItem({ kind: "file", name: first }, undefined, false);
      if (memoryData.memoryEnabled) await loadNotes();
    } catch (e) {
      error = errorMessage(e);
    } finally {
      loading = false;
    }
  }

  // A page reload or tab close with unsaved edits asks the browser's own question.
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (dirty) e.preventDefault();
  };

  onMount(() => {
    setLeaveGuard(() => dirty);
    window.addEventListener("beforeunload", onBeforeUnload);
    void load();
  });
  onDestroy(() => {
    setLeaveGuard(null);
    if (typeof window !== "undefined") window.removeEventListener("beforeunload", onBeforeUnload);
    if (noticeTimer) clearTimeout(noticeTimer);
    if (searchTimer) clearTimeout(searchTimer);
  });
</script>

<div class="page-scroll">
<div class="memory-page">
  <header class="page-head">
    <h1>{i18n.t("app.memory.title")}</h1>
    {#if notice}<span class="saved-pill" role="status">{notice}</span>{/if}
  </header>

  {#if error}<div class="alert alert-error">{error}</div>{/if}
  {#if loading && !memoryData}
    <p class="muted">{i18n.t("app.common.loading")}</p>
  {:else if memoryData}
    <section class="card upkeep-card" aria-label={i18n.t("app.memory.upkeepTitle")}>
      <div class="upkeep-top">
        <div>
          <h2>{i18n.t("app.memory.upkeepTitle")}</h2>
          <span class="upkeep-state muted">
            {memoryData.upkeep.entry && !memoryData.upkeep.entry.paused ? i18n.t("app.common.enabled") : i18n.t("app.common.disabled")}
            {#if memoryData.upkeep.entry}
              · {i18n.t("app.memory.schedule", {
                schedule: memoryData.upkeep.entry.schedule.kind === "cron"
                  ? memoryData.upkeep.entry.schedule.expr
                  : memoryData.upkeep.entry.schedule.kind === "once"
                    ? formatTime(memoryData.upkeep.entry.schedule.at)
                    : "webhook",
              })}
            {/if}
          </span>
        </div>
        <div class="btn-row">
          {#if !memoryData.upkeep.entry || memoryData.upkeep.entry.paused}
            <button type="button" class="btn btn-sm" disabled={busy} onclick={enableUpkeep}>{i18n.t("app.memory.reEnableUpkeep")}</button>
          {/if}
          <button type="button" class="btn btn-primary btn-sm" disabled={upkeepRunning} onclick={runUpkeepNow}>
            {upkeepRunning ? i18n.t("app.memory.runningUpkeep") : i18n.t("app.memory.runUpkeepNow")}
          </button>
        </div>
      </div>
      {#if !memoryData.upkeep.entry}<p class="muted upkeep-detail">{i18n.t("app.memory.upkeepOff")}</p>{/if}
      <p class="muted upkeep-detail">
        {#if memoryData.upkeep.lastTrigger}
          {i18n.t("app.memory.lastRun")}: {formatTime(memoryData.upkeep.lastTrigger.at)} · {memoryData.upkeep.lastTrigger.status}
          {#if memoryData.upkeep.lastTrigger.output}<span class="upkeep-output">{memoryData.upkeep.lastTrigger.output}</span>{/if}
        {:else}
          {i18n.t("app.memory.neverRan")}
        {/if}
      </p>
    </section>

    {#if !memoryData.memoryEnabled}<p class="memory-off muted">{i18n.t("app.memory.memoryOff")}</p>{/if}

    <div class="memory-panes" class:reader-open={readerOpen}>
      <aside class="card list-pane" aria-label={i18n.t("app.memory.items")}>
        <section class="list-section">
          <h2>{i18n.t("app.memory.coreFiles")}</h2>
          <div class="item-list">
            {#each coreFiles(memoryData.memoryEnabled) as name (name)}
              {@const file = memoryData.files[name]}
              <button
                type="button"
                class="list-button"
                class:active={sameItem(selected, { kind: "file", name })}
                onclick={() => requestItem({ kind: "file", name })}
              >
                <span class="mono item-name">{filename(name)}</span>
                <span class="usage mono" class:over-limit={file.overLimit}>{capPercent(file.bytes, file.maxBytes)}%</span>
              </button>
            {/each}
          </div>
        </section>

        {#if memoryData.memoryEnabled}
          <section class="list-section notes-section">
            <div class="notes-heading">
              <h2>{i18n.t("app.memory.notesCount", { n: notesList.length })}</h2>
              <button type="button" class="btn btn-sm" onclick={() => { newNoteOpen = !newNoteOpen; }}>
                <Icon name="add" size={15} />
                <span>{i18n.t("app.memory.newNote")}</span>
              </button>
            </div>
            {#if newNoteOpen}
              <form class="new-note" onsubmit={(e) => { e.preventDefault(); startNewNote(); }}>
                <input class="input mono" aria-label={i18n.t("app.memory.newNoteSlugPlaceholder")} placeholder={i18n.t("app.memory.newNoteSlugPlaceholder")} bind:value={newNoteSlug} />
                <div class="btn-row">
                  <button type="submit" class="btn btn-primary btn-sm" disabled={!newNoteSlug.trim()}>{i18n.t("app.memory.createNote")}</button>
                  <button type="button" class="btn btn-sm" onclick={() => { newNoteOpen = false; newNoteSlug = ""; }}>{i18n.t("app.common.cancel")}</button>
                </div>
              </form>
            {/if}
            <input
              type="search"
              class="input"
              aria-label={i18n.t("app.memory.notesSearchPlaceholder")}
              placeholder={i18n.t("app.memory.notesSearchPlaceholder")}
              bind:value={noteQuery}
              oninput={queueNoteSearch}
            />
            {#if notesList.length === 0}
              <p class="muted notes-empty">{i18n.t("app.memory.notesEmpty")}</p>
            {:else}
              <div class="item-list">
                {#each notesList as note (note.slug)}
                  <button
                    type="button"
                    class="list-button note-button"
                    class:active={sameItem(selected, { kind: "note", slug: note.slug })}
                    onclick={() => requestItem({ kind: "note", slug: note.slug }, note)}
                  >
                    <span class="note-label">
                      <strong>{note.title || note.slug}</strong>
                      <span class="mono muted">{note.slug}</span>
                    </span>
                    <span class="note-age muted">{relativeAge(note.mtimeMs)}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </section>
        {/if}
      </aside>

      <section class="card reader-pane" aria-label={i18n.t("app.memory.reader")}>
        <button type="button" class="btn btn-sm back-button" onclick={() => { readerOpen = false; }}>{i18n.t("app.memory.back")}</button>
        {#if !selected}
          <p class="muted select-prompt">{i18n.t("app.memory.selectPrompt")}</p>
        {:else if selected.kind === "file" && currentFile}
          <div class="reader-head">
            <div>
              <h2 class="mono">{filename(selected.name)}</h2>
              <p class="reader-meta muted">
                <span class="mono" class:over-limit={overLimit}>{i18n.t("app.memory.bytesUsed", { used: usedBytes, max: currentMax })}</span>
                <span>· {i18n.t("app.memory.lastModified")}: {formatTime(currentMtime)}</span>
              </p>
            </div>
            {#if !editing}
              <button type="button" class="btn btn-sm" disabled={Boolean(currentFile.error)} onclick={beginEdit}>{i18n.t("app.common.edit")}</button>
            {/if}
          </div>
          {#if currentFile.error}
            <div class="alert alert-error">{currentFile.error}</div>
          {:else if overLimit}
            <div class="alert alert-warning">{i18n.t("app.memory.overLimitHint")}</div>
          {/if}
          {#if editing}
            <textarea class="input mono editor" aria-label={filename(selected.name)} bind:value={draft}></textarea>
          {:else if currentFile.content.trim()}
            <div class="reader-content"><RichText text={currentFile.content} /></div>
          {:else}
            <p class="muted">{i18n.t("app.memory.emptyFile")}</p>
          {/if}
        {:else if selected.kind === "note" && activeNote}
          {@const note = noteParts(activeNote.content)}
          <div class="reader-head">
            <div>
              <h2>{selectedNote?.title || note.title || activeNote.slug}<span class="note-slug mono"> · {activeNote.slug}</span></h2>
              <p class="reader-meta muted">
                <span class="mono" class:over-limit={overLimit}>{i18n.t("app.memory.bytesUsed", { used: usedBytes, max: currentMax })}</span>
                <span>· {i18n.t("app.memory.lastModified")}: {formatTime(currentMtime)}</span>
              </p>
            </div>
            <div class="btn-row">
              {#if !editing}<button type="button" class="btn btn-sm" onclick={beginEdit}>{i18n.t("app.common.edit")}</button>{/if}
              <button type="button" class="btn btn-sm" disabled={busy} onclick={deleteNote}>{i18n.t("app.common.delete")}</button>
            </div>
          </div>
          {#if overLimit}<div class="alert alert-warning">{i18n.t("app.memory.overLimitHint")}</div>{/if}
          {#if editing}
            <textarea class="input mono editor" aria-label={`${activeNote.slug}.md`} bind:value={draft}></textarea>
          {:else}
            {#if note.keywords.length}
              <div class="chip-row" aria-label={i18n.t("app.memory.keywords")}>
                {#each note.keywords as keyword (keyword)}<span class="pill">{keyword}</span>{/each}
              </div>
            {/if}
            <div class="reader-content"><RichText text={note.body} /></div>
          {/if}
          {#if activeNote.links.length}
            <div class="chip-row note-links">
              <span class="muted">{i18n.t("app.memory.links")}:</span>
              {#each activeNote.links as link (link.slug)}
                {#if link.missing}
                  <span class="pill missing">{link.slug} ({i18n.t("app.memory.missing")})</span>
                {:else}
                  <button type="button" class="pill note-chip" onclick={() => requestItem({ kind: "note", slug: link.slug })}>{link.slug}</button>
                {/if}
              {/each}
            </div>
          {/if}
          {#if activeNote.backlinks.length}
            <div class="chip-row note-links">
              <span class="muted">{i18n.t("app.memory.backlinks")}:</span>
              {#each activeNote.backlinks as backlink (backlink)}
                <button type="button" class="pill note-chip" onclick={() => requestItem({ kind: "note", slug: backlink })}>{backlink}</button>
              {/each}
            </div>
          {/if}
        {:else if noteLoading}
          <p class="muted">{i18n.t("app.common.loading")}</p>
        {/if}

        {#if selected && (selected.kind === "file" || activeNote) && (editing || dirty)}
          <div class="btn-row editor-actions">
            <button type="button" class="btn btn-primary" disabled={busy || overLimit || Boolean(currentFile?.error)} onclick={saveSelected}>{i18n.t("app.common.save")}</button>
            <button type="button" class="btn" disabled={busy} onclick={cancelEdit}>{i18n.t("app.common.cancel")}</button>
          </div>
        {/if}
      </section>
    </div>
  {/if}
</div>
</div>

<style>
  .memory-page {
    padding: var(--space-5);
    max-width: 1280px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .page-head,
  .upkeep-top,
  .notes-heading,
  .reader-head,
  .reader-meta,
  .btn-row,
  .chip-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .page-head,
  .upkeep-top,
  .notes-heading,
  .reader-head {
    justify-content: space-between;
  }
  .page-head h1,
  .upkeep-card h2,
  .list-section h2,
  .reader-head h2 {
    margin: 0;
    font-weight: 600;
  }
  .page-head h1 { font-size: 20px; }
  .upkeep-card h2,
  .list-section h2 { font-size: 14px; }
  .reader-head h2 { font-size: 17px; }
  .saved-pill {
    padding: 5px 10px;
    border-radius: var(--radius-pill);
    background: var(--success-bg);
    color: var(--success);
    font-size: 13px;
  }
  .upkeep-card,
  .list-pane,
  .reader-pane {
    padding: var(--space-4);
  }
  .upkeep-card {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .upkeep-state,
  .upkeep-detail,
  .reader-meta {
    font-size: 12px;
  }
  .upkeep-detail { margin: 0; }
  .upkeep-output { display: block; white-space: pre-wrap; word-break: break-word; }
  .memory-off { margin: 0; }
  .memory-panes {
    display: grid;
    grid-template-columns: minmax(260px, 320px) minmax(0, 1fr);
    gap: var(--space-4);
    align-items: start;
  }
  .list-pane,
  .reader-pane {
    min-width: 0;
  }
  .list-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .notes-section {
    margin-top: var(--space-4);
    padding-top: var(--space-4);
    border-top: 1px solid var(--border);
  }
  .item-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .list-button {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 9px 10px;
    border: 1px solid transparent;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text);
    text-align: left;
    font: inherit;
  }
  .list-button:hover { background: var(--surface-1); }
  .list-button.active {
    border-color: var(--border);
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
  .item-name { overflow-wrap: anywhere; }
  .usage { font-size: 12px; color: var(--text-muted); flex-shrink: 0; }
  .note-button { align-items: flex-start; }
  .note-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
  .note-label strong,
  .note-label .muted { overflow-wrap: anywhere; }
  .note-label .muted,
  .note-age { font-size: 11px; }
  .note-age { flex-shrink: 0; }
  .new-note { display: flex; flex-direction: column; gap: var(--space-2); }
  .notes-empty { margin: var(--space-2) 0 0; font-size: 13px; }
  .reader-pane {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    min-height: 320px;
  }
  .reader-meta { margin: 4px 0 0; }
  .reader-content { min-width: 0; }
  .note-slug { color: var(--text-muted); font-size: 12px; font-weight: 400; }
  .editor { min-height: 360px; resize: vertical; line-height: 1.5; }
  .editor-actions { padding-top: var(--space-2); }
  .chip-row { align-items: center; }
  .pill {
    border: none;
    border-radius: var(--radius-pill);
    padding: 2px 8px;
    background: var(--surface-2);
    color: var(--text-muted);
    font: inherit;
    font-size: 11px;
  }
  .note-chip { cursor: pointer; }
  .note-chip:hover { color: var(--text); }
  .missing { opacity: 0.6; }
  .note-links { padding-top: var(--space-2); border-top: 1px solid var(--border); }
  .over-limit { color: var(--danger); font-weight: 600; }
  .back-button { display: none; align-self: flex-start; }
  .select-prompt { margin: auto; text-align: center; }

  @media (max-width: 859px) {
    .memory-page { padding: var(--space-3); }
    .memory-panes { display: block; }
    .memory-panes.reader-open .list-pane { display: none; }
    .memory-panes:not(.reader-open) .reader-pane { display: none; }
    .back-button { display: inline-flex; }
    .editor { min-height: 45vh; }
  }
</style>
