<script lang="ts">
  import { ICONS, type IconName } from "../lib/icons.ts";

  let { name, size = 20 }: { name: IconName; size?: number } = $props();
</script>

<svg
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="currentColor"
  aria-hidden="true"
  style="flex-shrink: 0; display: inline-block; vertical-align: middle;"
>
  <path d={ICONS[name]} />
</svg>
