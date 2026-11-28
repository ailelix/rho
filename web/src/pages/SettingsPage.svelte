<script lang="ts">
  import { i18n } from "../lib/i18n.svelte.ts";
</script>

<div class="page-pad">
  <div class="card">{i18n.t("settings.title")}</div>
</div>

<style>
  .page-pad {
    padding: var(--space-5);
  }
</style>
