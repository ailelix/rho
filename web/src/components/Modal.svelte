<script lang="ts">
  import { onMount, tick, type Snippet } from "svelte";
  import Icon from "./Icon.svelte";
  import { i18n } from "../lib/i18n.svelte.ts";

  let {
    title,
    onClose,
    children,
    footer,
    extraClass = "",
  }: {
    title: string;
    onClose: () => void;
    children?: Snippet;
    footer?: Snippet;
    extraClass?: string;
  } = $props();

  let card = $state<HTMLDivElement | null>(null);

  onMount(() => {
    void tick().then(() => card?.querySelector<HTMLElement>("input, select, textarea")?.focus());
  });

  function onKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") onClose();
  }
</script>

<svelte:window onkeydown={onKeydown} />

<div
  class="modal-backdrop"
  onclick={(e) => {
    if (e.target === e.currentTarget) onClose();
  }}
>
  <div class="modal-card card {extraClass}" role="dialog" aria-modal="true" aria-label={title} bind:this={card}>
    <div class="modal-head">
      <h3>{title}</h3>
      <button type="button" class="btn btn-sm" aria-label={i18n.t("app.common.close")} onclick={onClose}>
        <Icon name="close" size={15} />
      </button>
    </div>
    {@render children?.()}
    {#if footer}
      <div class="modal-actions">{@render footer()}</div>
    {/if}
  </div>
</div>
