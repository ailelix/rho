<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import Icon from "../components/Icon.svelte";
  import RichText from "../components/RichText.svelte";
  import { observeTextScripts } from "../lib/fonts.ts";
  import { formatTokens } from "../lib/format.ts";
  import { modelLists } from "../lib/models.svelte.ts";
  import ModelPicker from "../components/ModelPicker.svelte";
  import { i18n } from "../lib/i18n.svelte.ts";
  import {
    IDLE,
    activeSessionId,
    isTimedOut,
    onHistoryFrame,
    resetSwitch,
    showLoadingLine,
    startSwitch,
    type SwitchState,
  } from "../lib/session-switch.ts";
  import { earlierWindowStart, isAtBottom, windowOnFrame } from "../lib/transcript-window.ts";
  import { liveStatus } from "../lib/live-status.ts";
  import { SESSION_LIST_LIMIT, visibleSessions } from "../lib/session-list.ts";
  import { placeLabel } from "../lib/place-label.ts";
  import type {
    WebApprovalRequest,
    WebAttachedFile,
    WebCompletionItem,
    WebSecretRequest,
    WebServerFrame,
    WebSessionItem,
  } from "../../../src/web/protocol.ts";
  import type { ApprovalChoice } from "../../../src/approval/view.ts";
  import type { CommandInfo, StatusView } from "../../../src/gateway/platform.ts";
  import type { HistoryEntry } from "../../../src/gateway/history.ts";
  import { foldPlan } from "../../../src/utils/todo-view.ts";

  type TranscriptItem =
    | { id: string; kind: "compacted" }
    | { id: string; kind: "you"; text: string; images?: string[]; imageCount?: number }
    | { id: string; kind: "tools"; lines: string[] }
    | { id: string; kind: "rho"; text: string; cron?: boolean; btw?: boolean; command?: boolean }
    | { id: string; kind: "attach"; file: WebAttachedFile }
    | { id: string; kind: "ack"; ack: "steered" | "queued" }
    | { id: string; kind: "notice"; text: string }
    | { id: string; kind: "error"; text: string };

  interface PendingImage {
    id: string;
    name: string;
    mimeType: string;
    data: string;
    previewUrl: string;
  }

  interface PendingFileRef {
    id: string;
    name: string;
    size: number;
    path: string;
  }

  let seqCounter = 0;
  const nextId = () => `c-${++seqCounter}`;

  let connected = $state(false);
  let reconnecting = $state(false);
  let drawerOpen = $state(false);
  let sessionsExpanded = $state(false);
  let dragging = $state(false);
  let uploading = $state(false);

  let status = $state<StatusView | null>(null);
  const todoFold = $derived(foldPlan(status?.plan));
  let todoCollapsed = $state(false);
  let todoShowAll = $state(false);
  let sessions = $state<WebSessionItem[]>([]);
  let commands = $state<CommandInfo[]>([]);
  let transcript = $state<TranscriptItem[]>([]);
  let windowStart = $state(0);
  let activeProgress = $state<string | undefined>(undefined);
  let activeDetails = $state<string[]>([]);
  /** Which finished tool groups the owner opened, by transcript item id. */
  let openGroups = $state<Record<string, boolean>>({});
  let typing = $state(false);

  let pendingApprovals = $state<WebApprovalRequest[]>([]);
  let expandedApprovals = $state<Record<string, boolean>>({});
  let busyApprovals = $state<Record<string, boolean>>({});

  let pendingSecrets = $state<WebSecretRequest[]>([]);
  let secretValues = $state<Record<string, string>>({});

  let composerText = $state("");
  let pendingImages = $state<PendingImage[]>([]);
  let pendingFiles = $state<PendingFileRef[]>([]);
  let attachOpen = $state(false);
  let attachTraySeen = $state(false);
  const attachCount = $derived(pendingImages.length + pendingFiles.length);

  $effect(() => {
    if (attachCount === 0) {
      attachTraySeen = false;
      return;
    }
    if (!attachTraySeen) {
      attachTraySeen = true;
      attachOpen = true;
    }
  });

  let completions = $state<WebCompletionItem[]>([]);
  let completionOpen = $state(false);
  let completionIdx = $state(0);
  let completeSeq = 0;

  let scrollEl = $state<HTMLDivElement | null>(null);
  let chatMainEl = $state<HTMLElement | null>(null);
  let contentEl = $state<HTMLDivElement | null>(null);
  let dockEl = $state<HTMLDivElement | null>(null);
  let sentinelEl = $state<HTMLDivElement | null>(null);
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);

  let resizeObserver: ResizeObserver | undefined;
  const observedPopups = new Set<HTMLElement>();
  let sentinelObserver = $state<IntersectionObserver | undefined>(undefined);
  let pinned = true;
  let lastPinnedTop = 0;
  let loadingEarlier = false;

  let switchState = $state<SwitchState>(IDLE);
  const sessionView = $derived(
    visibleSessions(sessions, { expanded: sessionsExpanded, activeId: activeSessionId(switchState, sessions) }),
  );
  let now = $state(0);
  let switchTimer: ReturnType<typeof setInterval> | undefined;

  function stopSwitchTimer(): void {
    if (switchTimer !== undefined) {
      clearInterval(switchTimer);
      switchTimer = undefined;
    }
  }

  function beginSwitch(target: string): void {
    const t = performance.now();
    now = t;
    switchState = startSwitch(switchState, target, t);
    if (switchTimer === undefined) {
      switchTimer = setInterval(() => {
        const current = performance.now();
        now = current;
        if (isTimedOut(switchState, current)) {
          switchState = resetSwitch();
          stopSwitchTimer();
          transcript = [...transcript, { id: nextId(), kind: "error", text: i18n.t("app.chat.switchTimeout") }];
          void scrollToBottom();
        }
      }, 50);
    }
  }

  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;
  let disposed = false;

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function goalRound(goal: NonNullable<StatusView["goal"]>): string {
    const round = i18n.t("app.chat.goal.round", { r: goal.round, max: goal.maxRounds === 0 ? "∞" : goal.maxRounds });
    return `${round}${goal.status === "active" ? "" : ` (${goal.status})`}`;
  }

  function eventText(e: Extract<HistoryEntry, { kind: "event" }>): string {
    if (e.event === "resumed") return i18n.t("app.chat.resumed");
    if (e.event === "revised") return i18n.t("app.chat.revised");
    if (e.event === "goal_start") return i18n.t("app.chat.goalStarted");
    if (e.event === "goal_continue") return i18n.t("app.chat.goalContinuing", { round: e.round });
    if (e.event === "learn") return i18n.t("app.chat.learnStarted");
    return i18n.t(e.ok ? "app.chat.subagentFinished" : "app.chat.subagentFailed", { short: e.subagent });
  }

  function mapHistory(entries: HistoryEntry[]): TranscriptItem[] {
    const out: TranscriptItem[] = [];
    for (const e of entries) {
      if (e.kind === "tool") {
        // A run's tool lines fold into one group, as they do when a live run finishes.
        const last = out[out.length - 1];
        if (last?.kind === "tools") last.lines.push(e.line);
        else out.push({ id: nextId(), kind: "tools", lines: [e.line] });
      } else if (e.kind === "compacted") out.push({ id: nextId(), kind: "compacted" });
      else if (e.kind === "event") out.push({ id: nextId(), kind: "notice", text: eventText(e) });
      else if (e.kind === "you") out.push({ id: nextId(), kind: "you", text: e.text, ...(e.images?.length ? { images: e.images } : {}) });
      else out.push({ id: nextId(), kind: "rho", text: e.text });
    }
    return out;
  }

  /** Where the running run's tool group goes when it finishes: before anything the run posted (its reply comes first). */
  let runStart: number | undefined;
  /** Live tool lines shown while a run goes; older ones are counted above them. */
  const LIVE_DETAIL_LINES = 8;
  const live = $derived(liveStatus(activeProgress, activeDetails, LIVE_DETAIL_LINES));

  function markRunStart(): void {
    if (runStart === undefined) runStart = transcript.length;
  }

  /** Folds the finished run's tool lines into one collapsed group placed where the run began. */
  function foldRun(): void {
    if (activeDetails.length > 0) {
      const at = Math.min(runStart ?? transcript.length, transcript.length);
      const group: TranscriptItem = { id: nextId(), kind: "tools", lines: activeDetails };
      transcript = [...transcript.slice(0, at), group, ...transcript.slice(at)];
    }
    runStart = undefined;
  }

  function updateDockHeight(): void {
    const main = chatMainEl;
    const dock = dockEl;
    if (!main || !dock) return;
    const popups = new Set(dock.querySelectorAll<HTMLElement>(".completion-popup, .attachment-popup"));
    if (resizeObserver) {
      for (const old of observedPopups) {
        if (!popups.has(old)) {
          resizeObserver.unobserve(old);
          observedPopups.delete(old);
        }
      }
      for (const popup of popups) {
        if (!observedPopups.has(popup)) {
          resizeObserver.observe(popup);
          observedPopups.add(popup);
        }
      }
    }
    const box = dock.getBoundingClientRect();
    let visualTop = box.top;
    for (const popup of popups) visualTop = Math.min(visualTop, popup.getBoundingClientRect().top);
    // From the top of the dock (or a popup above it) to the bottom of the chat area, so the offset under the
    // floating dock counts too and the transcript's last item keeps its gap above the dock.
    main.style.setProperty("--dock-h", `${Math.max(0, main.getBoundingClientRect().bottom - visualTop)}px`);
  }

  function applyPinnedScroll(): void {
    if (!scrollEl) return;
    scrollEl.scrollTop = scrollEl.scrollHeight;
    lastPinnedTop = scrollEl.scrollTop;
  }

  function onTranscriptScroll(): void {
    if (!scrollEl) return;
    const top = scrollEl.scrollTop;
    if (isAtBottom(top, scrollEl.clientHeight, scrollEl.scrollHeight)) {
      pinned = true;
      lastPinnedTop = top;
    } else if (pinned && top < lastPinnedTop) {
      pinned = false;
    }
  }

  async function scrollToBottom(): Promise<void> {
    await tick();
    applyPinnedScroll();
  }

  async function loadEarlier(): Promise<void> {
    const el = scrollEl;
    if (!el || windowStart === 0 || loadingEarlier) return;
    loadingEarlier = true;
    try {
      const oldHeight = el.scrollHeight;
      const oldTop = el.scrollTop;
      windowStart = earlierWindowStart(windowStart);
      await tick();
      el.scrollTop = oldTop + (el.scrollHeight - oldHeight);
      if (windowStart > 0 && sentinelEl && sentinelObserver) {
        sentinelObserver.unobserve(sentinelEl);
        sentinelObserver.observe(sentinelEl);
      }
    } finally {
      loadingEarlier = false;
    }
  }

  $effect(() => {
    const el = sentinelEl;
    const obs = sentinelObserver;
    if (!el || !obs) return;
    obs.observe(el);
    return () => obs.unobserve(el);
  });

  function resizeComposer(): void {
    const el = textareaEl;
    if (!el) return;
    el.style.height = "auto";
    const style = getComputedStyle(el);
    const line = Number.parseFloat(style.lineHeight) || 20;
    const padding = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0);
    const max = line * 3 + padding;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }

  function sendWs(payload: unknown): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function handleServerFrame(frame: WebServerFrame): void {
    switch (frame.type) {
      case "welcome":
        connected = true;
        reconnecting = false;
        reconnectAttempt = 0;
        switchState = resetSwitch();
        stopSwitchTimer();
        status = frame.status;
        todoCollapsed = false;
        todoShowAll = false;
        sessions = frame.sessions;
        commands = frame.commands;
        transcript = mapHistory(frame.history);
        windowStart = windowOnFrame(windowStart, "welcome", transcript.length);
        activeProgress = frame.activeProgress;
        activeDetails = frame.activeDetails;
        runStart = frame.activeProgress !== undefined || frame.activeDetails.length > 0 ? transcript.length : undefined;
        typing = Boolean(frame.activeProgress);
        pendingApprovals = frame.pendingApprovals;
        pendingSecrets = frame.pendingSecrets;
        pinned = true;
        lastPinnedTop = 0;
        void scrollToBottom();
        return;

      case "status":
        status = frame.status;
        return;

      case "sessions":
        sessions = frame.sessions;
        return;

      case "history":
        switchState = onHistoryFrame(switchState);
        if (switchState.target !== null) return;
        stopSwitchTimer();
        transcript = mapHistory(frame.history);
        todoCollapsed = false;
        todoShowAll = false;
        windowStart = windowOnFrame(windowStart, "history", transcript.length);
        runStart = activeProgress !== undefined || activeDetails.length > 0 ? transcript.length : undefined;
        pinned = true;
        lastPinnedTop = 0;
        void scrollToBottom();
        return;

      case "user_message":
        observeTextScripts(frame.text);
        transcript = [
          ...transcript,
          {
            id: nextId(),
            kind: "you",
            text: frame.text,
            ...(frame.imageCount ? { imageCount: frame.imageCount } : {}),
            ...(frame.images?.length ? { images: frame.images } : {}),
          },
        ];
        void scrollToBottom();
        return;

      case "typing":
        typing = true;
        return;

      case "progress":
        typing = true;
        markRunStart();
        activeProgress = frame.line;
        observeTextScripts(frame.line);
        void scrollToBottom();
        return;

      case "detail":
        markRunStart();
        activeDetails = [...activeDetails, frame.line];
        observeTextScripts(frame.line);
        void scrollToBottom();
        return;

      case "finish_progress":
        typing = false;
        foldRun();
        activeProgress = undefined;
        activeDetails = [];
        return;

      case "reply":
        typing = false;
        observeTextScripts(frame.text);
        transcript = [...transcript, { id: nextId(), kind: "rho", text: frame.text, ...(frame.command ? { command: true } : {}) }];
        void scrollToBottom();
        return;

      case "btw":
        observeTextScripts(frame.text);
        transcript = [...transcript, { id: nextId(), kind: "rho", text: frame.text, btw: true }];
        void scrollToBottom();
        return;

      case "notice":
        transcript = [...transcript, { id: nextId(), kind: "notice", text: frame.text }];
        void scrollToBottom();
        return;

      case "cron_post":
        observeTextScripts(frame.text);
        transcript = [...transcript, { id: nextId(), kind: "rho", text: frame.text, cron: true }];
        void scrollToBottom();
        return;

      case "ack":
        transcript = [...transcript, { id: nextId(), kind: "ack", ack: frame.kind }];
        void scrollToBottom();
        return;

      case "attach":
        transcript = [...transcript, { id: nextId(), kind: "attach", file: frame.file }];
        void scrollToBottom();
        return;

      case "approval_request":
        if (!pendingApprovals.some((a) => a.id === frame.request.id)) {
          pendingApprovals = [...pendingApprovals, frame.request];
        }
        void scrollToBottom();
        return;

      case "approval_settled":
        pendingApprovals = pendingApprovals.filter((a) => a.id !== frame.id);
        delete busyApprovals[frame.id];
        return;

      case "secret_request":
        if (!pendingSecrets.some((s) => s.id === frame.request.id)) {
          pendingSecrets = [...pendingSecrets, frame.request];
        }
        void scrollToBottom();
        return;

      case "secret_settled":
        pendingSecrets = pendingSecrets.filter((s) => s.id !== frame.id);
        delete secretValues[frame.id];
        return;

      case "completions":
        if (frame.seq === undefined || frame.seq === completeSeq) {
          completions = frame.items;
          completionOpen = frame.items.length > 0 && composerText.startsWith("/");
          completionIdx = 0;
        }
        return;

      case "error":
        transcript = [...transcript, { id: nextId(), kind: "error", text: frame.message }];
        void scrollToBottom();
        return;
    }
  }

  function connect(): void {
    if (disposed || typeof window === "undefined") return;
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    const socket = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws = socket;

    socket.addEventListener("open", () => {
      connected = true;
      reconnecting = false;
      reconnectAttempt = 0;
    });

    socket.addEventListener("message", (ev) => {
      try {
        handleServerFrame(JSON.parse(String(ev.data)) as WebServerFrame);
      } catch {
        // ignore malformed frames
      }
    });

    socket.addEventListener("close", () => {
      if (ws === socket) ws = null;
      connected = false;
      switchState = resetSwitch();
      stopSwitchTimer();
      if (disposed) return;
      reconnecting = true;
      const delay = Math.min(1000 * 2 ** reconnectAttempt, 10000);
      reconnectAttempt++;
      reconnectTimer = setTimeout(connect, delay);
    });
  }

  function updateCompletions(val: string): void {
    if (!val.startsWith("/") || val.includes("\n")) {
      completions = [];
      completionOpen = false;
      return;
    }
    const seq = ++completeSeq;
    if (!val.includes(" ")) {
      const q = val.slice(1).toLowerCase();
      const local = commands
        .filter((c) => c.name.toLowerCase().startsWith(q))
        .map((c) => ({ value: `/${c.name}`, label: `/${c.name} — ${c.description}` }));
      completions = local;
      completionOpen = local.length > 0;
      completionIdx = 0;
      return;
    }
    sendWs({ type: "complete", text: val, seq });
  }

  function acceptCompletion(item: WebCompletionItem): void {
    if (item.value.startsWith("/")) {
      composerText = item.value.includes(" ") ? item.value : `${item.value} `;
    } else {
      const sp = composerText.indexOf(" ");
      composerText = sp >= 0 ? `${composerText.slice(0, sp + 1)}${item.value}` : item.value;
    }
    completionOpen = false;
    updateCompletions(composerText);
    textareaEl?.focus();
    void tick().then(resizeComposer);
  }

  /** The model dialog: opened from the top bar or a bare `/model`; a pick is sent as `/model <ref>`. */
  let modelDialogOpen = $state(false);
  let modelQuery = $state("");

  function openModelDialog(): void {
    modelQuery = "";
    modelDialogOpen = true;
  }

  function pickModel(arg: string): void {
    modelDialogOpen = false;
    if (connected) sendWs({ type: "message", text: `/model ${arg}` });
  }

  function submitMessage(): void {
    if (!connected) return;
    if (composerText.trim() === "/model" && !pendingImages.length && !pendingFiles.length) {
      composerText = "";
      completions = [];
      completionOpen = false;
      openModelDialog();
      void tick().then(resizeComposer);
      return;
    }
    const fileLines = pendingFiles.map((f) => `[Attachment saved: ${f.path}]`);
    const combinedText = [composerText.trimEnd(), ...fileLines].filter(Boolean).join("\n");
    const imgs = pendingImages.map((img) => ({ data: img.data, mimeType: img.mimeType }));

    if (!combinedText.trim() && imgs.length === 0) return;

    sendWs({
      type: "message",
      text: combinedText,
      ...(imgs.length ? { images: imgs.map((im) => ({ type: "image", ...im })) } : {}),
    });

    composerText = "";
    pendingImages = [];
    pendingFiles = [];
    attachOpen = false;
    completions = [];
    completionOpen = false;
    void tick().then(resizeComposer);
  }

  async function uploadFiles(files: FileList | File[]): Promise<void> {
    const list = Array.from(files);
    if (!list.length) return;
    uploading = true;
    try {
      const fd = new FormData();
      for (const f of list) fd.append("file", f);
      const res = await fetch("/api/chat/upload", {
        method: "POST",
        body: fd,
        credentials: "same-origin",
      });
      if (!res.ok) {
        const msg = await res.text();
        transcript = [...transcript, { id: nextId(), kind: "error", text: msg || `Upload failed (${res.status})` }];
        return;
      }
      const data = (await res.json()) as {
        items: (
          | { kind: "image"; name: string; mimeType: string; data: string }
          | { kind: "file"; name: string; size: number; path: string }
        )[];
      };
      for (const item of data.items) {
        if (item.kind === "image") {
          pendingImages = [
            ...pendingImages,
            {
              id: nextId(),
              name: item.name,
              mimeType: item.mimeType,
              data: item.data,
              previewUrl: `data:${item.mimeType};base64,${item.data}`,
            },
          ];
        } else {
          pendingFiles = [...pendingFiles, { id: nextId(), name: item.name, size: item.size, path: item.path }];
        }
      }
    } finally {
      uploading = false;
    }
  }

  /**
   * Files on the clipboard (a screenshot, a copied image) attach wherever the paste lands on the chat page, not only
   * in the composer: after a screenshot the focus is often elsewhere. A paste into another field (a secret) is left alone.
   */
  function handlePaste(e: ClipboardEvent): void {
    if (e.defaultPrevented) return;
    const target = e.target as HTMLElement | null;
    const otherField = target !== textareaEl && (target?.isContentEditable || target?.tagName === "INPUT" || target?.tagName === "TEXTAREA");
    if (otherField) return;
    const data = e.clipboardData;
    let files: File[] = Array.from(data?.files ?? []);
    if (!files.length) {
      for (const item of Array.from(data?.items ?? [])) {
        if (item.kind !== "file") continue;
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    textareaEl?.focus();
    void uploadFiles(files);
  }

  function handleDrop(e: DragEvent): void {
    e.preventDefault();
    dragging = false;
    if (e.dataTransfer?.files.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  }

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (completionOpen && completions.length > 0) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        completionIdx = (completionIdx + 1) % completions.length;
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        completionIdx = (completionIdx - 1 + completions.length) % completions.length;
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        const item = completions[completionIdx];
        if (item) acceptCompletion(item);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        completionOpen = false;
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      submitMessage();
    }
  }

  function answerApproval(id: string, choice: ApprovalChoice): void {
    busyApprovals[id] = true;
    sendWs({ type: "approve", id, choice });
  }

  function submitSecret(id: string, cancel = false): void {
    const val = cancel ? undefined : (secretValues[id] ?? "");
    sendWs({ type: "secret", id, ...(val !== undefined ? { value: val } : {}) });
  }

  function loadSession(target: string): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      beginSwitch(target);
    }
    sendWs({ type: "session_load", target });
    drawerOpen = false;
  }

  function startNewSession(): void {
    if (ws && ws.readyState === WebSocket.OPEN) {
      beginSwitch("new");
    }
    sendWs({ type: "session_new" });
    drawerOpen = false;
  }

  $effect(() => {
    attachOpen;
    completionOpen;
    completions.length;
    pendingImages.length;
    pendingFiles.length;
    todoCollapsed;
    todoShowAll;
    void tick().then(() => {
      if (disposed) return;
      updateDockHeight();
      if (pinned) applyPinnedScroll();
    });
  });

  onMount(() => {
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        updateDockHeight();
        if (pinned) applyPinnedScroll();
      });
      if (contentEl) resizeObserver.observe(contentEl);
      if (dockEl) resizeObserver.observe(dockEl);
    }
    if (typeof IntersectionObserver !== "undefined" && scrollEl) {
      sentinelObserver = new IntersectionObserver(
        (entries) => {
          if (entries.some((e) => e.isIntersecting)) void loadEarlier();
        },
        { root: scrollEl, rootMargin: "400px 0px 0px 0px" },
      );
    }
    connect();
    void tick().then(resizeComposer);
  });

  onDestroy(() => {
    disposed = true;
    stopSwitchTimer();
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    observedPopups.clear();
    sentinelObserver?.disconnect();
    sentinelObserver = undefined;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    ws?.close();
  });
</script>

<svelte:window
  onkeydown={(e) => {
    if (e.key !== "Escape") return;
    if (attachOpen) attachOpen = false;
    else if (modelDialogOpen) modelDialogOpen = false;
  }}
  onpaste={handlePaste}
/>

<div class="chat-shell">
  {#if drawerOpen}
    <button
      type="button"
      class="drawer-backdrop"
      aria-label={i18n.t("app.common.close")}
      onclick={() => (drawerOpen = false)}
    ></button>
  {/if}

  <aside class="sessions-pane" class:open={drawerOpen}>
    <div class="sessions-head">
      <h2>{i18n.t("app.chat.sessions")}</h2>
      <button type="button" class="btn btn-primary btn-sm" onclick={startNewSession}>
        <Icon name="add" size={16} />
        <span>{i18n.t("app.chat.newSession")}</span>
      </button>
    </div>

    <div class="sessions-list">
      {#if sessions.length === 0}
        <p class="muted empty-sessions">{i18n.t("app.chat.noSessions")}</p>
      {:else}
        {#each sessionView.shown as s (s.id)}
          <button
            type="button"
            class="session-item"
            class:active={s.id === activeSessionId(switchState, sessions)}
            onclick={() => loadSession(s.id)}
          >
            <div class="session-row">
              <span class="session-title">{s.title || i18n.t("app.chat.untitled")}</span>
              <span class="session-short mono">{s.short}</span>
            </div>
            <div class="session-meta">
              <span class="pill" class:pill-primary={s.attachedHere}>
                {s.attachedHere ? i18n.t("app.chat.attachedHere") : s.detached ? i18n.t("app.chat.detached") : placeLabel(s.wherePlace, s.where)}
              </span>
              {#if s.running}
                <span class="pill pill-running">{i18n.t("app.chat.running")}</span>
              {/if}
            </div>
          </button>
        {/each}
        {#if sessionView.hidden > 0}
          <button type="button" class="sessions-more" onclick={() => (sessionsExpanded = true)}>
            {i18n.t("app.chat.showMore", { n: sessionView.hidden })}
          </button>
        {:else if sessionsExpanded && sessions.length > SESSION_LIST_LIMIT}
          <button type="button" class="sessions-more" onclick={() => (sessionsExpanded = false)}>
            {i18n.t("app.chat.showLess")}
          </button>
        {/if}
      {/if}
    </div>
  </aside>

  <section
    class="chat-main"
    bind:this={chatMainEl}
    aria-label={i18n.t("app.nav.chat")}
    ondragover={(e) => {
      e.preventDefault();
      dragging = true;
    }}
    ondragleave={() => (dragging = false)}
    ondrop={handleDrop}
  >
    <header class="chat-topbar">
      <div class="topbar-left">
        <button
          type="button"
          class="btn-icon menu-toggle"
          title={i18n.t("app.nav.menu")}
          onclick={() => (drawerOpen = !drawerOpen)}
        >
          <Icon name="menu" size={20} />
        </button>
        <div class="topbar-info">
          <div class="topbar-title">{status?.session?.title || i18n.t("app.chat.untitled")}</div>
          {#if status}
            <div class="topbar-sub mono">
              <button type="button" class="model-btn" title={i18n.t("app.chat.changeModel")} onclick={openModelDialog}>
                <span class="model-name">{status.model}</span>
                <Icon name="expand" size={14} />
              </button>
              <span>· {formatTokens(status.contextTokens)} / {formatTokens(status.contextWindow)}</span>
              {#if status.goal}
                <span>· 🎯 {status.goal.round}{status.goal.maxRounds > 0 ? `/${status.goal.maxRounds}` : ""}{status.goal.status === "active" ? "" : ` (${status.goal.status})`}</span>
              {/if}
              {#if status.subagents}
                <span>· {status.subagents} {i18n.t("app.chat.subagents")}{status.acpSubagents ? ` (${status.acpSubagents} ACP)` : ""}</span>
              {/if}
            </div>
          {/if}
        </div>
      </div>
      {#if !connected}
        <span class="disconnect-pill">{reconnecting ? i18n.t("app.chat.disconnected") : i18n.t("app.common.loading")}</span>
      {/if}
    </header>

    {#if modelDialogOpen}
      <div class="modal-backdrop">
        <div class="modal-card card model-dialog" role="dialog" aria-modal="true" aria-labelledby="model-dialog-title">
          <div class="modal-head">
            <h3 id="model-dialog-title">{i18n.t("app.models.title")}</h3>
            <button type="button" class="btn btn-sm" aria-label={i18n.t("app.common.close")} onclick={() => (modelDialogOpen = false)}>
              <Icon name="close" size={15} />
            </button>
          </div>
          <ModelPicker bind:value={modelQuery} current={status?.model ?? ""} autofocus onPick={pickModel} />
          <div class="modal-actions">
            <button type="button" class="btn btn-sm" disabled={modelLists.loading} onclick={() => modelLists.load(true)}>
              <Icon name="refresh" size={15} />
              <span>{i18n.t("app.models.refresh")}</span>
            </button>
            <button type="button" class="btn btn-sm" onclick={() => pickModel("reset")}>{i18n.t("app.models.reset")}</button>
          </div>
        </div>
      </div>
    {/if}

    {#if dragging}
      <div class="drop-banner">{i18n.t("app.chat.dropHint")}</div>
    {/if}

    {#if showLoadingLine(switchState, now)}
      <div class="switch-loading">{i18n.t("app.chat.switching")}</div>
    {/if}

    <div
      class="transcript"
      class:switching={switchState.target !== null}
      bind:this={scrollEl}
      onscroll={onTranscriptScroll}
    >
      <div class="transcript-content" bind:this={contentEl}>
      {#if windowStart > 0}
        <div class="transcript-sentinel" bind:this={sentinelEl}></div>
      {/if}
      {#each transcript.slice(windowStart) as item (item.id)}
        {#if item.kind === "compacted"}
          <div class="compacted-divider">
            <span>{i18n.t("app.chat.compacted")}</span>
          </div>
        {:else if item.kind === "you"}
          <div class="msg-row msg-row-user">
            <div class="msg-bubble msg-user">
              {#if item.text}
                <div class="user-text">{item.text}</div>
              {/if}
              {#if item.images?.length}
                <div class="user-images">
                  {#each item.images as url (url)}
                    <a class="user-image" href={url} target="_blank" rel="noopener">
                      <img src={url} alt={i18n.t("app.chat.image")} loading="lazy" />
                    </a>
                  {/each}
                </div>
              {:else if item.imageCount}
                <div class="user-img-note muted">+{item.imageCount} image(s)</div>
              {/if}
            </div>
          </div>
        {:else if item.kind === "tools"}
          <div class="tool-group">
            <button
              type="button"
              class="tool-toggle"
              class:open={openGroups[item.id]}
              aria-expanded={Boolean(openGroups[item.id])}
              onclick={() => (openGroups[item.id] = !openGroups[item.id])}
            >
              <span>{item.lines.length === 1
                ? i18n.t("app.chat.toolsUsedOne")
                : i18n.t("app.chat.toolsUsed", { count: item.lines.length })}</span>
              <Icon name="expand" size={16} />
            </button>
            {#if openGroups[item.id]}
              <div class="tool-list mono">
                {#each item.lines as line, i (i)}
                  <div class="tool-row" title={line}>{line}</div>
                {/each}
              </div>
            {/if}
          </div>
        {:else if item.kind === "rho"}
          <div class="msg-row msg-row-rho">
            <div class="msg-bubble msg-rho" class:msg-cron={item.cron} class:msg-btw={item.btw}>
              {#if item.cron}
                <div class="cron-badge">{i18n.t("app.stats.sources.cron")}</div>
              {:else if item.btw}
                <div class="btw-badge">💬 btw</div>
              {/if}
              {#if item.command}
                <pre class="command-output mono">{item.text}</pre>
              {:else}
                <RichText text={item.text} />
              {/if}
            </div>
          </div>
        {:else if item.kind === "attach"}
          <div class="attach-card card">
            {#if item.file.mimeType.startsWith("image/")}
              <a class="attach-image" href={item.file.url} target="_blank" rel="noopener">
                <img src={item.file.url} alt={item.file.name} loading="lazy" />
              </a>
            {/if}
            <div class="attach-meta">
              <Icon name="attach" size={18} />
              <div>
                <div class="attach-name">{item.file.name}</div>
                <div class="muted attach-sub">
                  {formatBytes(item.file.size)}{item.file.caption ? ` · ${item.file.caption}` : ""}
                </div>
              </div>
            </div>
            <a class="btn btn-sm" href={item.file.url} download={item.file.name}>
              <Icon name="download" size={16} />
              <span>{i18n.t("app.chat.downloadFile")}</span>
            </a>
          </div>
        {:else if item.kind === "ack"}
          <div class="ack-note muted">
            {item.ack === "steered" ? i18n.t("app.chat.steered") : i18n.t("app.chat.queued")}
          </div>
        {:else if item.kind === "notice"}
          <div class="notice-note muted">{item.text}</div>
        {:else if item.kind === "error"}
          <div class="alert alert-error">{item.text}</div>
        {/if}
      {/each}

      {#if typing || activeProgress || activeDetails.length > 0}
        <div class="live-status">
          <div class="live-head">
            <span class="pulse-dot"></span>
            <span class="mono live-line" title={live.head}>{live.head}</span>
          </div>
          {#if live.lines.length > 0}
            <div class="live-details mono">
              {#if live.hidden > 0}
                <div class="live-line">{i18n.t("app.chat.earlierTools", { count: live.hidden })}</div>
              {/if}
              {#each live.lines as line, i (live.hidden + i)}
                <div class="live-line" title={line}>{line}</div>
              {/each}
            </div>
          {/if}
        </div>
      {/if}

      {#each pendingApprovals as ap (ap.id)}
        <div class="approval-card card" class:approval-background={ap.attached === false}>
          <div class="approval-head">
            <div class="approval-title">
              <Icon name="shield" size={18} />
              <strong>{i18n.t("app.chat.approval.title")}</strong>
              <span class="mono tool-tag">{ap.tool}</span>
            </div>
            <div class="approval-badges">
              {#if ap.attached === false}
                <span class="bg-session-badge">{i18n.t("app.chat.approval.backgroundSession")}</span>
              {/if}
              {#if ap.escalated}
                <span class="escalated-badge">{i18n.t("app.chat.approval.escalated")}: {ap.escalated}</span>
              {/if}
            </div>
          </div>
          {#if ap.session}
            <div class="approval-session muted">
              <span>{ap.session.title || i18n.t("app.chat.untitled")}</span>
              <span class="mono">({ap.session.short})</span>
            </div>
          {/if}
          <div class="approval-target mono">{ap.detail}</div>
          {#if ap.reasons.length}
            <ul class="approval-reasons">
              {#each ap.reasons as r}
                <li>{r}</li>
              {/each}
            </ul>
          {/if}
          {#if ap.alwaysRules.length}
            <div class="approval-rule muted mono">
              {i18n.t("app.chat.approval.rule")}: {ap.alwaysRules.join(", ")}
            </div>
          {/if}
          {#if ap.fullDetail}
            <button
              type="button"
              class="link-btn"
              onclick={() => (expandedApprovals[ap.id] = !expandedApprovals[ap.id])}
            >
              {expandedApprovals[ap.id] ? i18n.t("app.common.close") : i18n.t("app.chat.approval.details")}
            </button>
            {#if expandedApprovals[ap.id]}
              <pre class="approval-full mono">{ap.fullDetail}</pre>
            {/if}
          {/if}
          <div class="approval-actions">
            {#if ap.choices.includes("once")}
              <button
                type="button"
                class="btn btn-primary btn-sm"
                disabled={busyApprovals[ap.id]}
                onclick={() => answerApproval(ap.id, "once")}
              >
                {i18n.t("app.chat.approval.once")}
              </button>
            {/if}
            {#if ap.choices.includes("session")}
              <button
                type="button"
                class="btn btn-sm"
                disabled={busyApprovals[ap.id]}
                onclick={() => answerApproval(ap.id, "session")}
              >
                {i18n.t("app.chat.approval.session")}
              </button>
            {/if}
            {#if ap.choices.includes("always")}
              <button
                type="button"
                class="btn btn-sm"
                disabled={busyApprovals[ap.id]}
                onclick={() => answerApproval(ap.id, "always")}
              >
                {i18n.t("app.chat.approval.always")}
              </button>
            {/if}
            {#if ap.choices.includes("deny")}
              <button
                type="button"
                class="btn btn-danger btn-sm"
                disabled={busyApprovals[ap.id]}
                onclick={() => answerApproval(ap.id, "deny")}
              >
                {i18n.t("app.chat.approval.deny")}
              </button>
            {/if}
          </div>
        </div>
      {/each}

      {#each pendingSecrets as sec (sec.id)}
        <form
          class="secret-card card"
          onsubmit={(e) => {
            e.preventDefault();
            submitSecret(sec.id, false);
          }}
        >
          <div class="approval-title">
            <Icon name="key" size={18} />
            <strong>{i18n.t("app.chat.secret.title")}: <span class="mono">{sec.name}</span></strong>
          </div>
          <p class="muted secret-help">{i18n.t("app.chat.secret.prompt", { name: sec.name })}</p>
          <div class="secret-row">
            <input
              type="password"
              class="input mono"
              placeholder={i18n.t("app.chat.secret.placeholder")}
              bind:value={secretValues[sec.id]}
              autocomplete="off"
            />
            <button type="submit" class="btn btn-primary btn-sm">{i18n.t("app.chat.secret.submit")}</button>
            <button type="button" class="btn btn-sm" onclick={() => submitSecret(sec.id, true)}>
              {i18n.t("app.chat.secret.skip")}
            </button>
          </div>
        </form>
      {/each}
      </div>
    </div>

    <div class="composer-dock" bind:this={dockEl}>
      {#if todoFold && !todoFold.allDone}
        <div class="todo-card card" class:collapsed={todoCollapsed} class:show-all={todoShowAll}>
          <button
            type="button"
            class="todo-heading"
            aria-expanded={!todoCollapsed}
            aria-controls="chat-todo-steps"
            aria-label={todoCollapsed ? `${i18n.t("app.chat.todo.title")} · ${todoFold.done}/${todoFold.total}` : undefined}
            title={todoCollapsed ? `${i18n.t("app.chat.todo.title")} · ${todoFold.done}/${todoFold.total}` : undefined}
            onclick={() => {
              todoCollapsed = !todoCollapsed;
              if (todoCollapsed) todoShowAll = false;
            }}
          >
            <span class="todo-count">
              {#if todoCollapsed}
                {todoFold.done}/{todoFold.total}
              {:else}
                {i18n.t("app.chat.todo.title")} · {todoFold.done}/{todoFold.total}
              {/if}
            </span>
            <Icon name="expand" size={15} />
          </button>
          {#if !todoCollapsed}
            <div class="todo-steps" id="chat-todo-steps">
              {#if todoShowAll}
                {#each status?.plan ?? [] as step, i (i)}
                  <div
                    class="todo-step"
                    class:todo-done={step.status === "done"}
                    class:todo-active={step.status === "in_progress"}
                    class:todo-pending={step.status === "pending"}
                  >
                    <span class="todo-mark">{step.status === "done" ? "✓" : step.status === "in_progress" ? "■" : "□"}</span>
                    <span>{step.text}</span>
                  </div>
                {/each}
              {:else}
                {#each todoFold.lines as line, i (i)}
                  {#if line.kind === "done"}
                    <button type="button" class="todo-step todo-done todo-expand-row" onclick={() => (todoShowAll = true)}>
                      <span class="todo-mark">✓</span>
                      <span>{i18n.t("app.chat.todo.done", { n: line.count })}</span>
                    </button>
                  {:else}
                    <div
                      class="todo-step"
                      class:todo-active={line.kind === "active"}
                      class:todo-pending={line.kind === "pending"}
                    >
                      <span class="todo-mark">{line.kind === "active" ? "■" : "□"}</span>
                      <span>{line.text}</span>
                    </div>
                  {/if}
                {/each}
                {#if todoFold.more > 0}
                  <button type="button" class="todo-more todo-expand-row muted" onclick={() => (todoShowAll = true)}>
                    {i18n.t("app.chat.todo.more", { n: todoFold.more })}
                  </button>
                {/if}
              {/if}
            </div>
          {/if}
        </div>
      {/if}

      {#if status?.goal}
        <div class="goal-line" title={status.goal.text ?? goalRound(status.goal)}>
          🎯 {i18n.t("app.activity.kinds.goal")} · {goalRound(status.goal)}{status.goal.text ? ` · ${status.goal.text}` : ""}
        </div>
      {/if}

      <div class="composer-wrap">
      {#if completionOpen && completions.length > 0}
        <div class="completion-popup card" role="listbox">
          {#each completions.slice(0, 10) as item, idx (item.value)}
            <button
              type="button"
              class="completion-item"
              class:selected={idx === completionIdx}
              onclick={() => acceptCompletion(item)}
            >
              <span class="mono">{item.value}</span>
              <span class="muted completion-label">{item.label}</span>
            </button>
          {/each}
        </div>
      {/if}

      {#if attachOpen}
        <button
          type="button"
          class="attachment-backdrop"
          aria-label={i18n.t("app.common.close")}
          onclick={() => (attachOpen = false)}
        ></button>
        <div class="attachment-popup card" role="dialog" aria-label={i18n.t("app.chat.attachments")}>
          <div class="attachment-head">
            <span>{i18n.t("app.chat.attachments")}</span>
            <button type="button" class="btn-icon attachment-close" aria-label={i18n.t("app.common.close")} onclick={() => (attachOpen = false)}>
              <Icon name="close" size={16} />
            </button>
          </div>
          {#if pendingImages.length === 0 && pendingFiles.length === 0}
            <p class="muted attachment-empty">{i18n.t("app.chat.noAttachments")}</p>
          {:else}
            <div class="attachment-list">
              {#each pendingImages as img (img.id)}
                <div class="attachment-thumb">
                  <img src={img.previewUrl} alt={img.name} />
                  <button
                    type="button"
                    class="chip-remove"
                    aria-label={i18n.t("app.common.delete")}
                    onclick={() => (pendingImages = pendingImages.filter((x) => x.id !== img.id))}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              {/each}
              {#each pendingFiles as f (f.id)}
                <div class="attachment-file">
                  <Icon name="attach" size={16} />
                  <div class="attachment-file-info">
                    <span class="attachment-file-name">{f.name}</span>
                    <span class="muted attachment-file-size">{formatBytes(f.size)}</span>
                  </div>
                  <button
                    type="button"
                    class="attachment-remove"
                    aria-label={i18n.t("app.common.delete")}
                    onclick={() => (pendingFiles = pendingFiles.filter((x) => x.id !== f.id))}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              {/each}
            </div>
          {/if}
          <button type="button" class="btn btn-sm attachment-add" disabled={uploading} onclick={() => fileInputEl?.click()}>
            <Icon name="attach" size={16} />
            <span>{i18n.t("app.chat.addFiles")}</span>
          </button>
        </div>
      {/if}

      <div class="composer-box card">
        <input
          type="file"
          multiple
          hidden
          bind:this={fileInputEl}
          onchange={(e) => {
            const target = e.currentTarget;
            if (target.files?.length) void uploadFiles(target.files);
            target.value = "";
          }}
        />

        <textarea
          bind:this={textareaEl}
          class="composer-input"
          rows={1}
          placeholder={i18n.t("app.chat.placeholder")}
          bind:value={composerText}
          oninput={(e) => { updateCompletions(e.currentTarget.value); resizeComposer(); }}
          onkeydown={handleKeyDown}
        ></textarea>

        <div class="composer-actions">
          <button
            type="button"
            class="btn-icon attach-btn"
            class:active={attachOpen}
            title={i18n.t("app.chat.attachFile")}
            aria-label={i18n.t("app.chat.attachFile")}
            aria-expanded={attachOpen}
            disabled={uploading}
            onclick={() => (attachOpen = !attachOpen)}
          >
            <Icon name="attach" size={20} />
            {#if pendingImages.length + pendingFiles.length > 0}
              <span class="attach-count">{pendingImages.length + pendingFiles.length}</span>
            {/if}
          </button>
          <button
            type="button"
            class="btn btn-primary btn-send"
            disabled={!connected || uploading || (!composerText.trim() && pendingImages.length === 0 && pendingFiles.length === 0)}
            onclick={submitMessage}
          >
            <Icon name="send" size={18} />
            <span class="send-label">{i18n.t("app.chat.send")}</span>
          </button>
        </div>
      </div>
      </div>
    </div>
  </section>
</div>

<style>
  .chat-shell {
    display: flex;
    height: 100%;
    min-height: 0;
    position: relative;
  }
  .sessions-pane {
    width: 260px;
    flex-shrink: 0;
    border-right: 1px solid var(--border);
    background: var(--surface);
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .sessions-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--border);
    gap: var(--space-2);
  }
  .sessions-head h2 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
  }
  .sessions-list {
    flex: 1;
    overflow-y: auto;
    padding: var(--space-2);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .sessions-more {
    width: 100%;
    padding: 8px 12px;
    border: none;
    border-radius: var(--radius-sm, 8px);
    background: transparent;
    color: var(--text-muted);
    font-size: 13px;
    text-align: center;
    cursor: pointer;
  }
  .sessions-more:hover {
    background: var(--surface-1);
    color: var(--text);
  }
  .empty-sessions {
    padding: var(--space-4);
    text-align: center;
    margin: 0;
  }
  .session-item {
    text-align: left;
    border: 1px solid transparent;
    background: transparent;
    border-radius: var(--radius-md);
    padding: var(--space-2) var(--space-3);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .session-item:hover {
    background: var(--surface-1);
  }
  .session-item.active {
    background: var(--primary-container);
    color: var(--on-primary-container);
    border-color: transparent;
  }
  .session-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }
  .session-title {
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-short {
    font-size: 11px;
    opacity: 0.75;
    flex-shrink: 0;
  }
  .session-meta {
    display: flex;
    gap: 6px;
    flex-wrap: wrap;
  }
  .pill {
    font-size: 11px;
    padding: 1px 7px;
    border-radius: var(--radius-pill);
    background: var(--surface-2);
    color: var(--text-muted);
  }
  .pill-primary {
    background: var(--surface);
    color: var(--on-primary-container);
  }
  .pill-running {
    background: var(--success-bg);
    color: var(--success);
  }
  .chat-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    position: relative;
  }
  .chat-topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--border);
    background: var(--surface);
  }
  .topbar-left {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
  }
  .topbar-info {
    min-width: 0;
  }
  .topbar-title {
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .topbar-sub {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 12px;
    color: var(--text-muted);
    overflow: hidden;
    white-space: nowrap;
    min-width: 0;
  }
  .topbar-sub > span {
    flex-shrink: 0;
  }
  .model-btn {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    min-width: 0;
    padding: 1px 4px;
    margin-left: -4px;
    border: none;
    border-radius: var(--radius-sm);
    background: none;
    color: inherit;
    font: inherit;
    cursor: pointer;
  }
  .model-btn:hover {
    background: var(--surface-2);
    color: var(--text);
  }
  .model-name {
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .model-dialog {
    max-width: 640px;
  }
  /* Doubled class: `.btn-icon`'s display comes later in this sheet and would otherwise show the button on wide
     screens, where the sessions pane is already in view and the drawer does nothing. */
  .btn-icon.menu-toggle {
    display: none;
  }
  .disconnect-pill {
    font-size: 12px;
    padding: 4px 10px;
    border-radius: var(--radius-pill);
    background: var(--warning-bg);
    color: var(--warning);
    flex-shrink: 0;
  }
  .drop-banner {
    position: absolute;
    inset: 12px;
    z-index: 20;
    border: 2px dashed var(--primary);
    background: rgba(59, 91, 169, 0.08);
    border-radius: var(--radius-lg);
    display: flex;
    align-items: center;
    justify-content: center;
    font-weight: 600;
    pointer-events: none;
  }
  .switch-loading {
    padding: 4px var(--space-4);
    font-size: 12px;
    color: var(--text-muted);
    background: var(--surface-1);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  .transcript {
    flex: 1;
    overflow-y: auto;
    padding: var(--space-4);
    /* --dock-h reaches from the dock's top to the bottom edge; 16px more keeps a gap above it. */
    padding-bottom: calc(var(--dock-h, 0px) + 16px);
  }
  .transcript.switching {
    opacity: 0.55;
    pointer-events: none;
    transition: opacity 0.1s;
  }
  .transcript-content {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .transcript-sentinel {
    height: 1px;
  }
  .compacted-divider {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    color: var(--text-muted);
    font-size: 12px;
    margin: var(--space-2) 0;
  }
  .compacted-divider::before,
  .compacted-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--border);
  }
  .msg-row {
    display: flex;
  }
  .msg-row-user {
    justify-content: flex-end;
  }
  .msg-row-rho {
    justify-content: flex-start;
  }
  .msg-bubble {
    max-width: min(820px, 92%);
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-lg);
  }
  .msg-user {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
  .user-text {
    white-space: pre-wrap;
    word-break: break-word;
  }
  .msg-rho {
    background: var(--surface);
    border: 1px solid var(--border);
  }
  .msg-cron {
    border-left: 3px solid var(--primary);
  }
  .cron-badge {
    font-size: 11px;
    font-weight: 600;
    color: var(--primary);
    margin-bottom: 4px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  /* Command output: line breaks and column alignment matter, so it is plain monospace, not markdown. */
  .command-output {
    margin: 0;
    font-size: 12.5px;
    line-height: 1.55;
    white-space: pre;
    overflow-x: auto;
  }
  .msg-btw {
    border-style: dashed;
    background: var(--surface-2);
  }
  .btw-badge {
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    margin-bottom: 4px;
  }
  .user-img-note {
    margin-top: 4px;
    font-size: 12px;
  }
  .user-images {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    margin-top: 6px;
  }
  .user-image img {
    display: block;
    max-width: 220px;
    max-height: 160px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
    object-fit: cover;
  }
  .attach-card {
    flex-wrap: wrap;
  }
  .attach-image img {
    display: block;
    max-width: 260px;
    max-height: 180px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border);
  }
  /* A flex child with overflow other than visible may shrink to nothing; transcript items keep their height. */
  .transcript-content > * {
    flex-shrink: 0;
  }
  /* A finished run's tool calls: one quiet line that opens into the list. */
  .tool-group {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 6px;
    min-width: 0;
  }
  .tool-toggle {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 2px 0;
    border: none;
    background: none;
    color: var(--text-muted);
    font: inherit;
    font-size: 13px;
    cursor: pointer;
  }
  .tool-toggle:hover {
    color: var(--text);
  }
  .tool-toggle :global(svg) {
    transform: rotate(-90deg);
    transition: transform 0.15s;
  }
  .tool-toggle.open :global(svg) {
    transform: none;
  }
  /* One box around the whole list; rows sit inside it with no dividers. */
  .tool-list {
    align-self: stretch;
    min-width: 0;
    padding: 8px 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface-1);
    font-size: 12px;
    line-height: 1.7;
    color: var(--text-muted);
  }
  .tool-row {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .attach-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3);
    max-width: 520px;
  }
  .attach-meta {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
  }
  .attach-name {
    font-weight: 500;
  }
  .attach-sub {
    font-size: 12px;
  }
  .notice-note {
    font-size: 12px;
    white-space: pre-wrap;
  }
  .ack-note {
    font-size: 12px;
    text-align: right;
  }
  /* The running run: plain dim text, no card, until it folds into a tool group. */
  .live-status {
    min-width: 0;
    color: var(--text-muted);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .live-head {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 13px;
    min-width: 0;
  }
  .live-line {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .pulse-dot {
    flex-shrink: 0;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--primary);
    animation: pulse 1.2s ease-in-out infinite;
  }
  @keyframes pulse {
    0%, 100% { opacity: 0.35; }
    50% { opacity: 1; }
  }
  .live-details {
    min-width: 0;
    font-size: 12px;
    color: var(--text-muted);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .approval-card,
  .secret-card {
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    border-color: var(--primary);
  }
  .approval-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
  .approval-title {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .tool-tag {
    font-size: 12px;
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: var(--surface-2);
  }
  .approval-card.approval-background {
    border-color: var(--warning);
  }
  .approval-badges {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .bg-session-badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: var(--primary-container);
    color: var(--on-primary-container);
    font-weight: 600;
  }
  .approval-session {
    font-size: 12px;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .escalated-badge {
    font-size: 11px;
    padding: 2px 8px;
    border-radius: var(--radius-pill);
    background: var(--warning-bg);
    color: var(--warning);
    font-weight: 600;
  }
  .approval-target {
    background: var(--surface-1);
    padding: 6px 10px;
    border-radius: var(--radius-sm);
    font-size: 12px;
    overflow-x: auto;
  }
  .approval-reasons {
    margin: 0;
    padding-left: 18px;
    font-size: 13px;
    color: var(--text-muted);
  }
  .approval-rule {
    font-size: 12px;
  }
  .approval-full {
    margin: 0;
    padding: 8px;
    background: var(--surface-1);
    border-radius: var(--radius-sm);
    font-size: 12px;
    max-height: 200px;
    overflow: auto;
  }
  .approval-actions,
  .secret-row {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
    margin-top: var(--space-1);
  }
  .secret-row .input {
    flex: 1;
    min-width: 180px;
  }
  .secret-help {
    margin: 0;
    font-size: 13px;
  }
  .link-btn {
    align-self: flex-start;
    border: none;
    background: transparent;
    color: var(--primary);
    padding: 0;
    font-size: 12px;
  }
  .composer-dock {
    position: absolute;
    left: 50%;
    bottom: var(--space-4);
    transform: translateX(-50%);
    z-index: 10;
    width: min(820px, calc(100% - 32px));
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .composer-wrap {
    position: relative;
    display: flex;
    flex-direction: column;
  }
  .todo-card {
    align-self: flex-start;
    width: fit-content;
    max-width: 100%;
    padding: 0;
    overflow: hidden;
    box-shadow: var(--shadow);
  }
  .todo-card.collapsed {
    border-radius: var(--radius-pill);
  }
  .todo-heading {
    width: 100%;
    border: none;
    background: transparent;
    color: var(--text);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 8px 12px;
    font-size: 12px;
    font-weight: 600;
    text-align: left;
    white-space: nowrap;
  }
  .todo-card.collapsed .todo-heading {
    gap: 3px;
    padding: 4px 8px 4px 11px;
  }
  .todo-count {
    font-variant-numeric: tabular-nums;
  }
  .todo-heading:hover {
    background: var(--surface-1);
  }
  .todo-heading :global(svg) {
    transition: transform 0.15s;
  }
  .todo-card.collapsed .todo-heading :global(svg) {
    transform: rotate(180deg);
  }
  .todo-steps {
    padding: 0 8px 8px;
    display: flex;
    flex-direction: column;
    gap: 2px;
    font-size: 12px;
  }
  .todo-card.show-all .todo-steps {
    max-height: min(320px, 40vh);
    overflow-y: auto;
  }
  .todo-step {
    display: flex;
    align-items: flex-start;
    gap: 7px;
    padding: 4px 6px;
    border-radius: var(--radius-sm);
    overflow-wrap: anywhere;
  }
  .todo-mark {
    flex-shrink: 0;
    width: 12px;
    text-align: center;
  }
  .todo-step > span:last-child {
    min-width: 0;
  }
  .todo-done,
  .todo-pending,
  .todo-more {
    color: var(--text-muted);
  }
  .todo-active {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
  .todo-more {
    padding: 4px 6px 4px 25px;
    border-radius: var(--radius-sm);
    text-align: left;
  }
  .todo-expand-row {
    width: 100%;
    border: none;
    background: transparent;
    text-align: left;
  }
  .todo-expand-row:hover {
    background: var(--surface-1);
    color: var(--text);
  }
  .goal-line {
    min-width: 0;
    padding: 0 12px;
    overflow: hidden;
    color: var(--text-muted);
    font-size: 12px;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .completion-popup {
    position: absolute;
    left: 0;
    right: 0;
    bottom: 100%;
    margin-bottom: 6px;
    max-height: 240px;
    overflow-y: auto;
    padding: 4px;
    z-index: 15;
    box-shadow: var(--shadow);
  }
  .completion-item {
    width: 100%;
    border: none;
    background: transparent;
    border-radius: var(--radius-sm);
    padding: 7px 10px;
    display: flex;
    align-items: baseline;
    gap: var(--space-3);
    text-align: left;
  }
  .completion-item:hover,
  .completion-item.selected {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
  .completion-label {
    font-size: 12px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  /* Pending attachments: a popup above the send button, not a strip that pushes the composer up. */
  .attachment-backdrop {
    position: fixed;
    inset: 0;
    z-index: 14;
    border: none;
    background: transparent;
  }
  .attachment-popup {
    position: absolute;
    right: 0;
    bottom: 100%;
    z-index: 16;
    width: min(360px, calc(100% - 2 * var(--space-4)));
    max-height: 320px;
    margin-bottom: 6px;
    padding: var(--space-2);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    overflow-y: auto;
    box-shadow: var(--shadow);
  }
  .attachment-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    font-weight: 600;
    font-size: 13px;
    padding: 0 2px;
  }
  .attachment-close {
    width: 26px;
    height: 26px;
  }
  .attachment-empty {
    margin: 0;
    padding: var(--space-2);
    font-size: 13px;
  }
  .attachment-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .attachment-thumb {
    position: relative;
    width: 100%;
    max-height: 140px;
    border-radius: var(--radius-sm);
    overflow: hidden;
    border: 1px solid var(--border);
    background: var(--surface-1);
  }
  .attachment-thumb img {
    display: block;
    width: 100%;
    max-height: 140px;
    object-fit: contain;
  }
  .attachment-file {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 8px;
    border-radius: var(--radius-sm);
    background: var(--surface-1);
    border: 1px solid var(--border);
    min-width: 0;
  }
  .attachment-file-info {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .attachment-file-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 13px;
  }
  .attachment-file-size {
    font-size: 11px;
  }
  .attachment-remove {
    border: none;
    background: transparent;
    padding: 2px;
    display: flex;
    flex-shrink: 0;
    color: var(--text-muted);
  }
  .attachment-remove:hover {
    color: var(--text);
  }
  .chip-remove {
    position: absolute;
    top: 4px;
    right: 4px;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    border: none;
    background: rgba(0, 0, 0, 0.65);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 0;
  }
  .attachment-add {
    align-self: flex-start;
  }
  .composer-box {
    display: flex;
    align-items: flex-end;
    gap: var(--space-2);
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    background: var(--surface);
    box-shadow: var(--shadow);
  }
  .composer-actions {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }
  /* Same height as the 34px icon buttons and the one-line textarea: a taller send button made the row taller and,
     with the row aligned to the bottom, all the extra space landed above the text. */
  .btn-send {
    height: 34px;
    padding-block: 0;
  }
  .attach-btn {
    position: relative;
  }
  .attach-btn.active {
    background: var(--surface-1);
    color: var(--text);
  }
  .attach-count {
    position: absolute;
    top: 2px;
    right: 0;
    min-width: 16px;
    height: 16px;
    padding: 0 4px;
    border-radius: var(--radius-pill);
    background: var(--primary);
    color: var(--on-primary, #fff);
    font-size: 10px;
    font-weight: 600;
    line-height: 16px;
    text-align: center;
  }
  .composer-input {
    flex: 1;
    border: none;
    background: transparent;
    resize: none;
    outline: none;
    min-height: 34px;
    padding: calc((34px - 1.45em) / 2) 2px;
    line-height: 1.45;
  }
  .btn-icon {
    border: none;
    background: transparent;
    border-radius: var(--radius-pill);
    width: 34px;
    height: 34px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--text-muted);
    flex-shrink: 0;
  }
  .btn-icon:hover {
    background: var(--surface-1);
    color: var(--text);
  }
  .btn-sm {
    padding: 5px 12px;
    font-size: 13px;
  }
  .btn-danger {
    background: var(--danger-bg);
    color: var(--danger);
    border-color: transparent;
  }
  .drawer-backdrop {
    display: none;
  }

  @media (max-width: 860px) {
    .composer-dock {
      width: calc(100% - 32px);
      bottom: var(--space-3);
    }
    .btn-icon.menu-toggle {
      display: inline-flex;
    }
    .sessions-pane {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 0;
      z-index: 30;
      transform: translateX(-100%);
      transition: transform 0.16s ease;
    }
    .sessions-pane.open {
      transform: translateX(0);
    }
    .drawer-backdrop {
      display: block;
      position: absolute;
      inset: 0;
      z-index: 25;
      background: rgba(0, 0, 0, 0.35);
      border: none;
    }
    .send-label {
      display: none;
    }
  }
</style>
