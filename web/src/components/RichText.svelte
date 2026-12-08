<script lang="ts">
  import { tick } from "svelte";
  import { observeTextScripts } from "../lib/fonts.ts";
  import { copyText } from "../lib/clipboard.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import { cachedHighlight, highlightCodeWithShiki, renderMermaidSvg, renderRichText } from "../lib/markdown.ts";
  import { escapeHtml } from "../lib/rich-text-rules.ts";
  import { theme } from "../lib/theme.svelte.ts";

  const NEAR_VIEW_DWELL_MS = 200;

  let { text }: { text: string } = $props();

  let container = $state<HTMLDivElement | null>(null);
  let html = $state("");
  let renderGen = 0;
  /** The rendered code blocks' source, by id, for the copy buttons. */
  let codeById = new Map<string, string>();

  /**
   * Buttons inside the rendered HTML are handled here, on the container, rather than bound after each render:
   * the HTML may not be in the DOM yet when the render resolves, and a button bound too early never answers.
   */
  function onContainerClick(e: MouseEvent): void {
    const target = e.target instanceof Element ? e.target : null;
    const copyBtn = target?.closest<HTMLButtonElement>("button[data-copy-id]");
    if (copyBtn) {
      const code = codeById.get(copyBtn.dataset.copyId ?? "");
      if (code === undefined) return;
      const copyLabel = i18n.t("app.common.copy");
      void copyText(code).then((ok) => {
        copyBtn.textContent = ok ? i18n.t("app.common.copied") : i18n.t("app.common.copyFailed");
        setTimeout(() => {
          if (copyBtn.isConnected) copyBtn.textContent = copyLabel;
        }, 1400);
      });
      return;
    }
    // External images load only on a click, and then without a Referer.
    const imgBtn = target?.closest<HTMLButtonElement>("button[data-rho-img]");
    if (imgBtn) {
      const img = document.createElement("img");
      img.referrerPolicy = "no-referrer";
      img.alt = imgBtn.dataset.rhoAlt ?? "";
      if (imgBtn.title) img.title = imgBtn.title;
      img.src = imgBtn.dataset.rhoImg ?? "";
      imgBtn.replaceWith(img);
    }
  }

  function isDarkNow(): boolean {
    if (theme.mode === "dark") return true;
    if (theme.mode === "light") return false;
    return typeof window !== "undefined" && window.matchMedia("(prefers-color-scheme: dark)").matches;
  }

  $effect(() => {
    const src = text;
    const copyLabel = i18n.t("app.common.copy");
    const mmdFallback = i18n.t("app.chat.mermaidFallback");
    const loadImage = (host: string) => i18n.t("app.chat.loadImage", { host });
    const dark = isDarkNow();
    const myGen = ++renderGen;
    let observer: IntersectionObserver | undefined;
    const dwellTimers = new Map<Element, ReturnType<typeof setTimeout>>();
    let disposed = false;

    observeTextScripts(src);

    void renderRichText(src, { copy: copyLabel, loadImage }).then(async (res) => {
      if (disposed || myGen !== renderGen) return;
      codeById = new Map(res.codeBlocks.map((b) => [b.id, b.code]));
      html = res.html;
      // Wait for Svelte to flush `{@html html}` into `container` before reaching into it.
      await tick();
      if (disposed || myGen !== renderGen || !container) return;

      const pending = new Map<Element, () => void>();
      const ensureObserver = (): IntersectionObserver | undefined => {
        if (observer || typeof IntersectionObserver === "undefined") return observer;
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const run = pending.get(entry.target);
              if (!run) continue;
              if (entry.isIntersecting) {
                if (dwellTimers.has(entry.target)) continue;
                const timer = setTimeout(() => {
                  dwellTimers.delete(entry.target);
                  if (disposed || myGen !== renderGen) return;
                  pending.delete(entry.target);
                  observer?.unobserve(entry.target);
                  run();
                }, NEAR_VIEW_DWELL_MS);
                dwellTimers.set(entry.target, timer);
              } else {
                const timer = dwellTimers.get(entry.target);
                if (timer !== undefined) {
                  clearTimeout(timer);
                  dwellTimers.delete(entry.target);
                }
              }
            }
          },
          { root: container?.closest<HTMLElement>(".transcript") ?? null, rootMargin: "100% 0px" },
        );
        return observer;
      };

      for (const block of res.codeBlocks) {
        if (!block.lang) continue;
        const body = container.querySelector<HTMLElement>(`[data-code-body="${block.id}"]`);
        if (!body) continue;
        const cached = cachedHighlight(block.code, block.lang, dark);
        if (cached) {
          body.innerHTML = cached;
          continue;
        }
        const run = () => {
          void highlightCodeWithShiki(block.code, block.lang, dark).then((highlighted) => {
            if (disposed || myGen !== renderGen || !highlighted || !container) return;
            const target = container.querySelector<HTMLElement>(`[data-code-body="${block.id}"]`);
            if (target) target.innerHTML = highlighted;
          });
        };
        const obs = ensureObserver();
        if (obs) {
          pending.set(body, run);
          obs.observe(body);
        } else {
          run();
        }
      }

      for (const mmd of res.mermaids) {
        const slot = container.querySelector<HTMLElement>(`[data-rho-mermaid="${mmd.id}"]`);
        if (!slot) continue;
        const run = () => {
          void renderMermaidSvg(mmd.code, dark).then((out) => {
            if (disposed || myGen !== renderGen || !container) return;
            const target = container.querySelector<HTMLElement>(`[data-rho-mermaid="${mmd.id}"]`);
            if (!target) return;
            if (out.ok) {
              target.className = "rho-mermaid";
              target.innerHTML = out.svg;
            } else {
              target.className = "rho-mermaid-fallback";
              target.innerHTML = `<div class="rho-mermaid-note">${escapeHtml(mmdFallback)}</div><pre><code>${escapeHtml(mmd.code)}</code></pre>`;
            }
          });
        };
        const obs = ensureObserver();
        if (obs) {
          pending.set(slot, run);
          obs.observe(slot);
        } else {
          run();
        }
      }
    });

    return () => {
      disposed = true;
      for (const timer of dwellTimers.values()) clearTimeout(timer);
      dwellTimers.clear();
      observer?.disconnect();
      observer = undefined;
    };
  });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="rho-md" bind:this={container} onclick={onContainerClick}>
  {@html html}
</div>

<style>
  .rho-md {
    word-break: break-word;
    line-height: 1.6;
  }
  .rho-md :global(> :first-child) {
    margin-top: 0;
  }
  .rho-md :global(> :last-child) {
    margin-bottom: 0;
  }
  .rho-md :global(p),
  .rho-md :global(ul),
  .rho-md :global(ol),
  .rho-md :global(blockquote),
  .rho-md :global(table) {
    margin: 0.55em 0;
  }
  .rho-md :global(ul),
  .rho-md :global(ol) {
    padding-left: 1.4em;
  }
  .rho-md :global(.rho-ext-img) {
    font: inherit;
    font-size: 0.9em;
    color: var(--text-muted);
    background: transparent;
    border: 1px dashed var(--border);
    border-radius: 6px;
    padding: 0.3em 0.7em;
    cursor: pointer;
  }
  .rho-md :global(.rho-ext-img:hover) {
    color: inherit;
  }
  .rho-md :global(blockquote) {
    border-left: 3px solid var(--border);
    margin-left: 0;
    padding: 0.1em 0 0.1em 0.9em;
    color: var(--text-muted);
  }
  .rho-md :global(a) {
    color: var(--primary);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  .rho-md :global(code:not(pre code)) {
    background: var(--surface-2);
    padding: 0.12em 0.4em;
    border-radius: 6px;
    font-size: 0.9em;
  }
  .rho-md :global(.rho-code-wrap) {
    margin: 0.65em 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
    background: var(--surface);
  }
  .rho-md :global(.rho-code-head) {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 12px;
    background: var(--surface-1);
    border-bottom: 1px solid var(--border);
    font-size: 12px;
    color: var(--text-muted);
  }
  .rho-md :global(.rho-code-copy) {
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: var(--radius-sm);
    padding: 2px 8px;
    font-size: 11px;
    color: var(--text);
  }
  .rho-md :global(.rho-code-copy:hover) {
    background: var(--surface-2);
  }
  .rho-md :global(.rho-code-body pre) {
    margin: 0;
    padding: 12px 14px;
    overflow-x: auto;
    background: transparent !important;
  }
  .rho-md :global(.rho-code-body pre),
  .rho-md :global(.rho-code-body pre code) {
    font-family: var(--font-mono);
    font-size: 13px;
    line-height: 1.5;
  }
  .rho-md :global(table) {
    border-collapse: collapse;
    width: 100%;
    overflow-x: auto;
    display: block;
  }
  .rho-md :global(th),
  .rho-md :global(td) {
    border: 1px solid var(--border);
    padding: 6px 10px;
    text-align: left;
  }
  .rho-md :global(th) {
    background: var(--surface-1);
    font-weight: 600;
  }
  .rho-md :global(.rho-math-display) {
    overflow-x: auto;
    margin: 0.6em 0;
    padding: 4px 0;
  }
  .rho-md :global(.rho-mermaid) {
    overflow-x: auto;
    margin: 0.65em 0;
    padding: 12px;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    background: var(--surface);
  }
  .rho-md :global(.rho-mermaid-fallback) {
    margin: 0.65em 0;
    border: 1px solid var(--border);
    border-radius: var(--radius-md);
    overflow: hidden;
    background: var(--surface);
  }
  .rho-md :global(.rho-mermaid-note) {
    padding: 6px 12px;
    background: var(--warning-bg);
    color: var(--warning);
    font-size: 12px;
    border-bottom: 1px solid var(--border);
  }
  .rho-md :global(.rho-mermaid-fallback pre) {
    margin: 0;
    padding: 12px;
    overflow-x: auto;
    font-size: 13px;
  }
</style>
