<script lang="ts">
  // The one logo file, as the repo keeps it; its own width and height are overridden below.
  import logoSvg from "../../../assets/logo.svg?raw";

  let { size = 40, radius = 10 }: { size?: number; radius?: number } = $props();
</script>

<span class="logo" style="width: {size}px; height: {size}px; border-radius: {radius}px;" title="rho">
  {@html logoSvg}
</span>

<style>
  .logo {
    display: inline-flex;
    flex-shrink: 0;
    overflow: hidden;
  }
  .logo :global(svg) {
    width: 100%;
    height: 100%;
    display: block;
  }
</style>
