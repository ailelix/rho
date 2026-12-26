<script lang="ts">
  /**
   * A model list with a search box, grouped by provider. `panel` shows the list all the time (the chat's dialog);
   * `combo` is an input whose list drops down while it has focus (a role's field). Either way the text typed can
   * be used as it is, so a model no list knows is still reachable.
   */
  import { onMount } from "svelte";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { filterModels, modelLists, type CatalogModel, type ModelLists } from "../lib/models.svelte.ts";

  let {
    value = $bindable(""),
    mode = "panel",
    extras = [],
    roleRefs = true,
    current = "",
    placeholder = "",
    autofocus = false,
    lists = modelLists,
    onPick = () => {},
  }: {
    value?: string;
    mode?: "panel" | "combo";
    /** Values offered above the models, such as `@default`. */
    extras?: string[];
    /** False where `@role` is not a valid value, so typed text like it is not offered. */
    roleRefs?: boolean;
    /** The model in use, marked in the list. */
    current?: string;
    placeholder?: string;
    autofocus?: boolean;
    lists?: ModelLists;
    onPick?: (ref: string) => void;
  } = $props();

  const MAX_ROWS = 400;

  let inputEl = $state<HTMLInputElement | null>(null);
  let listEl = $state<HTMLDivElement | null>(null);
  let open = $state(false);
  /** The row Enter picks: the first one in the panel; none in a combo until the arrows move. */
  let highlight = $state(-1);
  /** In combo mode the field's own text filters only once the owner types; focusing shows the whole list. */
  let typed = $state(false);

  type Row =
    | { kind: "head"; label: string; count: number; error?: string }
    | { kind: "item"; ref: string; model?: CatalogModel; idx: number };

  /** A ref without its thinking level (`:high`), as the lists name models. */
  const bare = (ref: string): string => ref.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/, "");
  const currentRef = $derived(bare(current));

  const query = $derived(mode === "combo" && !typed ? "" : value);

  const view = $derived.by(() => {
    const q = query.trim().toLowerCase();
    const rows: Row[] = [];
    let idx = 0;
    const roles = extras.filter((e) => !q || e.toLowerCase().includes(q));
    if (roles.length) {
      rows.push({ kind: "head", label: i18n.t("app.models.roles"), count: roles.length });
      for (const e of roles) rows.push({ kind: "item", ref: e, idx: idx++ });
    }
    let hidden = 0;
    for (const g of filterModels(lists.providers, query)) {
      const p = g.provider;
      rows.push({ kind: "head", label: p.name === p.id ? p.id : `${p.name} · ${p.id}`, count: g.models.length, ...(p.error ? { error: p.error } : {}) });
      for (const m of g.models) {
        if (idx >= MAX_ROWS) { hidden++; continue; }
        rows.push({ kind: "item", ref: m.ref, model: m, idx: idx++ });
      }
    }
    return { rows, count: idx, hidden };
  });

  /** Typed text that looks like a ref (`provider/model` or `@role`) no row shows: offered last, as typed. */
  const typedRef = $derived.by(() => {
    const t = value.trim();
    if (!t || /\s/.test(t) || !(t.includes("/") || (roleRefs && t.startsWith("@"))) || (mode === "combo" && !typed)) return "";
    return view.rows.some((r) => r.kind === "item" && r.ref === t) ? "" : t;
  });
  const total = $derived(view.count + (typedRef ? 1 : 0));

  $effect(() => {
    // A new filter starts at the top in the panel, and with nothing chosen in a combo.
    void query;
    highlight = mode === "panel" ? 0 : -1;
  });

  $effect(() => {
    void lists.load();
  });

  onMount(() => {
    void lists.load().then(() => {
      // The panel opens on the model in use.
      if (mode !== "panel" || !currentRef || value) return;
      const row = view.rows.find((r) => r.kind === "item" && r.ref === currentRef);
      if (row && row.kind === "item") {
        highlight = row.idx;
        scrollToHighlight("center");
      }
    });
    if (autofocus) inputEl?.focus();
  });

  function tokens(n: number): string {
    if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
    if (n >= 1_000) return `${Number((n / 1_000).toFixed(n >= 100_000 ? 0 : 1))}K`;
    return String(n);
  }

  function pick(ref: string): void {
    value = ref;
    typed = false;
    open = false;
    highlight = mode === "panel" ? 0 : -1;
    onPick(ref);
  }

  function scrollToHighlight(block: ScrollLogicalPosition = "nearest"): void {
    queueMicrotask(() => listEl?.querySelector(".row.hl")?.scrollIntoView({ block }));
  }

  function move(by: number): void {
    open = true;
    if (!total) return;
    highlight = highlight < 0 ? (by > 0 ? 0 : total - 1) : (highlight + by + total) % total;
    scrollToHighlight();
  }

  function onKey(e: KeyboardEvent): void {
    if (e.isComposing) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Enter") {
      // A combo with nothing chosen keeps what is in the field.
      if (highlight < 0 || (mode === "combo" && !open)) {
        open = false;
        return;
      }
      e.preventDefault();
      if (typedRef && highlight === view.count) return pick(typedRef);
      const row = view.rows.find((r) => r.kind === "item" && r.idx === highlight);
      if (row && row.kind === "item") pick(row.ref);
    } else if (e.key === "Escape" && mode === "combo" && open) {
      e.preventDefault();
      e.stopPropagation();
      open = false;
    }
  }
</script>

<div class="picker" class:combo={mode === "combo"}>
  <input
    bind:this={inputEl}
    class="input mono"
    bind:value
    placeholder={placeholder || i18n.t("app.models.search")}
    autocomplete="off"
    spellcheck="false"
    onkeydown={onKey}
    oninput={() => { typed = true; open = true; }}
    onfocus={() => { if (mode === "combo") open = true; }}
    onclick={() => { if (mode === "combo") open = true; }}
    onblur={() => { if (mode === "combo") setTimeout(() => { open = false; typed = false; }, 150); }}
  />
  {#if mode === "panel" || open}
    <div class="list" bind:this={listEl} role="listbox">
      {#each view.rows as row (row.kind === "head" ? `h:${row.label}` : `i:${row.ref}`)}
        {#if row.kind === "head"}
          <div class="head">
            <span>{row.label}</span>
            <span class="muted">{row.count}</span>
            {#if row.error}<span class="err" title={row.error}>⚠ {row.error}</span>{/if}
          </div>
        {:else}
          {@const hl = highlight === row.idx}
          <button
            type="button"
            class="row"
            class:hl
            class:current={row.ref === currentRef || row.ref === current}
            role="option"
            aria-selected={hl}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => pick(row.ref)}
          >
            <span class="mono id">{row.model ? row.model.id : row.ref}</span>
            {#if row.model}
              <span class="facts muted">
                {#if row.model.contextWindow}{tokens(row.model.contextWindow)}{/if}
                {#if row.model.vision} · {i18n.t("app.models.vision")}{/if}
              </span>
            {/if}
          </button>
        {/if}
      {/each}
      {#if typedRef}
        <button type="button" class="row typed" class:hl={highlight === view.count} onmousedown={(e) => e.preventDefault()} onclick={() => pick(typedRef)}>
          <span class="mono">{i18n.t("app.models.useTyped", { text: typedRef })}</span>
        </button>
      {/if}
      {#if view.hidden}
        <div class="note muted">{i18n.t("app.models.more", { count: view.hidden })}</div>
      {/if}
      {#if lists.loading && !lists.providers.length}
        <div class="note muted">{i18n.t("app.common.loading")}</div>
      {:else if !view.count && !typedRef}
        <div class="note muted">{lists.error || i18n.t("app.models.empty")}</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .picker {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    min-width: 0;
  }
  .picker.combo {
    position: relative;
  }
  .list {
    max-height: min(55vh, 460px);
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-sm);
    background: var(--surface);
  }
  .combo .list {
    position: absolute;
    top: calc(100% + 4px);
    left: 0;
    right: 0;
    z-index: 30;
    max-height: 300px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.25);
  }
  .head {
    position: sticky;
    top: 0;
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    padding: 6px 12px;
    font-size: 12px;
    font-weight: 600;
    background: var(--surface-1);
    border-bottom: 1px solid var(--border);
    min-width: 0;
  }
  .err {
    color: var(--danger);
    font-weight: 400;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .row {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-3);
    width: 100%;
    padding: 6px 12px;
    border: none;
    background: none;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }
  .row:hover,
  .row.hl {
    background: var(--surface-2);
  }
  .row.current .id {
    color: var(--primary);
    font-weight: 600;
  }
  .row.typed {
    color: var(--primary);
  }
  .id {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }
  .facts {
    flex-shrink: 0;
    font-size: 12px;
  }
  .note {
    padding: 8px 12px;
    font-size: 12px;
  }
</style>
