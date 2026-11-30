<script lang="ts">
  import { onMount } from "svelte";
  import Icon from "../components/Icon.svelte";
  import { apiGet } from "../lib/api.ts";
  import { formatTokens } from "../lib/format.ts";
  import { i18n } from "../lib/i18n.svelte.ts";
  import type { StatsGroupBy, UsageReport } from "../../../src/web/stats.ts";
  import type { UsageDailyBucket, UsagePreset } from "../../../src/store/usage.ts";

  const RANGES: UsagePreset[] = ["24h", "7d", "30d", "all"];
  const PALETTE = [
    "#3b5ba9",
    "#2a8f7a",
    "#c26d1f",
    "#7b4bb7",
    "#b93c58",
    "#2d7fb8",
    "#5d7a2b",
    "#788296",
  ];

  let range = $state<UsagePreset>("7d");
  let by = $state<StatsGroupBy>("provider");
  let loading = $state(true);
  let error = $state<string | null>(null);
  let report = $state<UsageReport | null>(null);
  let hoveredIdx = $state<number | null>(null);
  let expandedSources = $state<Record<string, boolean>>({});

  function formatInt(n: number): string {
    return new Intl.NumberFormat(i18n.lang === "zh-CN" ? "zh-CN" : "en-US").format(n);
  }

  function formatCost(cost: number | null | undefined): string {
    if (cost == null) return "—";
    if (cost === 0) return "$0.00";
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    return `$${cost.toFixed(2)}`;
  }

  function formatRate(rate: number | null | undefined): string {
    if (rate == null) return "—";
    return `${(rate * 100).toFixed(1)}%`;
  }

  function totalOf(r: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning?: number }): number {
    return r.input + r.output + r.cacheRead + r.cacheWrite + (r.reasoning ?? 0);
  }

  function dayTotal(d: UsageDailyBucket): number {
    return totalOf(d);
  }

  function seriesKeysOf(daily: UsageDailyBucket[]): string[] {
    const totals = new Map<string, number>();
    for (const day of daily) {
      for (const s of day.series) {
        totals.set(s.key, (totals.get(s.key) ?? 0) + totalOf(s));
      }
    }
    return [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  }

  async function load(): Promise<void> {
    loading = true;
    error = null;
    try {
      report = await apiGet<UsageReport>(`/api/usage?range=${range}&by=${by}`);
    } catch (e) {
      error = e instanceof Error ? e.message : i18n.t("app.common.error");
    } finally {
      loading = false;
    }
  }

  function selectRange(next: UsagePreset): void {
    if (range === next) return;
    range = next;
    void load();
  }

  function selectBy(next: StatsGroupBy): void {
    if (by === next) return;
    by = next;
    void load();
  }

  const seriesKeys = $derived(report ? seriesKeysOf(report.daily) : []);
  const colorMap = $derived(new Map(seriesKeys.map((k, idx) => [k, PALETTE[idx % PALETTE.length]!])));
  const maxDayTokens = $derived(
    report ? Math.max(1, ...report.daily.map((d) => dayTotal(d))) : 1,
  );
  const hoveredDay = $derived(
    report && hoveredIdx != null ? (report.daily[hoveredIdx] ?? null) : null,
  );

  onMount(() => {
    void load();
  });
</script>

<div class="page-scroll">
<div class="stats-page">
  <header class="page-head">
    <h1>{i18n.t("app.stats.title")}</h1>
    <div class="range-group" role="group" aria-label={i18n.t("app.stats.title")}>
      {#each RANGES as r}
        <button
          type="button"
          class="seg-btn"
          class:active={range === r}
          onclick={() => selectRange(r)}
        >
          {i18n.t(`app.stats.ranges.${r}`)}
        </button>
      {/each}
    </div>
  </header>

  {#if error}
    <div class="alert alert-error">{error}</div>
  {/if}

  {#if loading && !report}
    <p class="muted">{i18n.t("app.common.loading")}</p>
  {:else if report}
    <section class="cards-grid">
      <div class="card stat-card">
        <div class="stat-label">{i18n.t("app.stats.cards.totalTokens")}</div>
        <div class="stat-value mono" title={formatInt(totalOf(report.totals))}>{formatTokens(totalOf(report.totals))}</div>
        <div class="stat-sub muted mono">
          in {formatTokens(report.totals.input)} · out {formatTokens(report.totals.output)} · cache {formatTokens(report.totals.cacheRead)}
        </div>
      </div>

      <div class="card stat-card">
        <div class="stat-label">{i18n.t("app.stats.cards.cost")}</div>
        <div class="stat-value mono">{formatCost(report.totals.cost)}</div>
      </div>

      <div class="card stat-card">
        <div class="stat-label">{i18n.t("app.stats.cards.calls")}</div>
        <div class="stat-value mono">{formatInt(report.totals.calls)}</div>
      </div>

      <div class="card stat-card">
        <div class="stat-label">{i18n.t("app.stats.cards.cacheRate")}</div>
        <div class="stat-value mono">{formatRate(report.totals.cacheRate)}</div>
      </div>
    </section>

    <section class="card panel">
      <div class="panel-head">
        <h2>{i18n.t("app.stats.chart.title")}</h2>
        <div class="range-group">
          <button
            type="button"
            class="seg-btn"
            class:active={by === "provider"}
            onclick={() => selectBy("provider")}
          >
            {i18n.t("app.stats.chart.byProvider")}
          </button>
          <button
            type="button"
            class="seg-btn"
            class:active={by === "model"}
            onclick={() => selectBy("model")}
          >
            {i18n.t("app.stats.chart.byModel")}
          </button>
        </div>
      </div>

      {#if report.totals.calls === 0 || report.daily.length === 0}
        <p class="muted chart-empty">{i18n.t("app.stats.chart.empty")}</p>
      {:else}
        {@const W = 720}
        {@const H = 220}
        {@const PAD_L = 50}
        {@const PAD_R = 14}
        {@const PAD_T = 14}
        {@const PAD_B = 28}
        {@const innerW = W - PAD_L - PAD_R}
        {@const innerH = H - PAD_T - PAD_B}
        {@const colW = innerW / report.daily.length}
        {@const barW = Math.max(4, Math.min(28, colW * 0.68))}
        {@const labelStep = Math.max(1, Math.ceil(report.daily.length / 8))}

        <div class="chart-wrap">
          <svg viewBox="0 0 {W} {H}" class="usage-svg" role="img" aria-label={i18n.t("app.stats.chart.title")}>
            {#each [0, 0.5, 1] as frac}
              {@const y = PAD_T + innerH * (1 - frac)}
              <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} class="grid-line" />
              <text x={PAD_L - 8} y={y + 4} text-anchor="end" class="axis-text">
                {formatTokens(Math.round(maxDayTokens * frac))}
              </text>
            {/each}

            {#each report.daily as day, i (day.date)}
              {@const x = PAD_L + i * colW + (colW - barW) / 2}
              {@const ordered = [...day.series].sort(
                (a, b) => seriesKeys.indexOf(b.key) - seriesKeys.indexOf(a.key),
              )}
              {@const segOffsets = (() => {
                let accY = PAD_T + innerH;
                return ordered.map((s) => {
                  const val = totalOf(s);
                  const h = (val / maxDayTokens) * innerH;
                  accY -= h;
                  return { key: s.key, y: accY, h, color: colorMap.get(s.key) ?? "#788296" };
                });
              })()}

              <g
                class="bar-col"
                role="img"
                aria-label={day.date}
                onmouseenter={() => (hoveredIdx = i)}
                onmouseleave={() => {
                  if (hoveredIdx === i) hoveredIdx = null;
                }}
              >
                <rect
                  x={PAD_L + i * colW}
                  y={PAD_T}
                  width={colW}
                  height={innerH}
                  fill="transparent"
                />
                {#each segOffsets as seg (seg.key)}
                  {#if seg.h > 0}
                    <rect
                      x={x}
                      y={seg.y}
                      width={barW}
                      height={seg.h}
                      rx={1.5}
                      fill={seg.color}
                      opacity={hoveredIdx === null || hoveredIdx === i ? 0.92 : 0.45}
                    />
                  {/if}
                {/each}
              </g>

              {#if i % labelStep === 0 || i === report.daily.length - 1}
                <text
                  x={PAD_L + i * colW + colW / 2}
                  y={H - 6}
                  text-anchor="middle"
                  class="axis-text"
                >
                  {day.date.slice(5)}
                </text>
              {/if}
            {/each}
          </svg>

          {#if hoveredDay}
            <div class="chart-tooltip card">
              <div class="tt-head">
                <strong class="mono">{hoveredDay.date}</strong>
                <span class="mono">
                  {formatTokens(dayTotal(hoveredDay))} {i18n.t("app.stats.tables.tokens")} · {hoveredDay.calls} {i18n.t("app.stats.tables.calls")} · {formatCost(hoveredDay.cost)}
                </span>
              </div>
              {#if hoveredDay.series.length > 0}
                <div class="tt-series">
                  {#each hoveredDay.series as s (s.key)}
                    <div class="tt-row">
                      <span class="dot" style:background={colorMap.get(s.key) ?? "#788296"}></span>
                      <span class="mono">{s.key}</span>
                      <span class="mono muted">{formatTokens(totalOf(s))} ({formatCost(s.cost)})</span>
                    </div>
                  {/each}
                </div>
              {/if}
            </div>
          {/if}

          <div class="legend">
            {#each seriesKeys as key (key)}
              <div class="legend-item">
                <span class="dot" style:background={colorMap.get(key)}></span>
                <span class="mono">{key}</span>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </section>

    <section class="card panel">
      <h2>{i18n.t("app.stats.tables.modelsTitle")}</h2>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>{i18n.t("app.stats.tables.provider")}</th>
              <th>{i18n.t("app.stats.tables.model")}</th>
              <th class="num">{i18n.t("app.stats.tables.input")}</th>
              <th class="num">{i18n.t("app.stats.tables.output")}</th>
              <th class="num">{i18n.t("app.stats.tables.cacheRead")}</th>
              <th class="num">{i18n.t("app.stats.tables.cacheWrite")}</th>
              <th class="num">{i18n.t("app.stats.tables.cacheRate")}</th>
              <th class="num">{i18n.t("app.stats.tables.cost")}</th>
              <th class="num">{i18n.t("app.stats.tables.calls")}</th>
            </tr>
          </thead>
          <tbody>
            {#if report.byModel.length === 0}
              <tr><td colspan="9" class="muted">{i18n.t("app.stats.chart.empty")}</td></tr>
            {:else}
              {#each report.byModel as row (`${row.provider}/${row.model}`)}
                <tr>
                  <td class="mono">{row.provider}</td>
                  <td class="mono">{row.model}</td>
                  <td class="num mono" title={formatInt(row.input)}>{formatTokens(row.input)}</td>
                  <td class="num mono" title={formatInt(row.output)}>{formatTokens(row.output)}</td>
                  <td class="num mono" title={formatInt(row.cacheRead)}>{formatTokens(row.cacheRead)}</td>
                  <td class="num mono" title={formatInt(row.cacheWrite)}>{formatTokens(row.cacheWrite)}</td>
                  <td class="num mono">{formatRate(row.cacheRate)}</td>
                  <td class="num mono">{formatCost(row.cost)}</td>
                  <td class="num mono">{formatInt(row.calls)}</td>
                </tr>
              {/each}
            {/if}
          </tbody>
        </table>
      </div>
    </section>

    <section class="card panel">
      <h2>{i18n.t("app.stats.tables.sourcesTitle")}</h2>
      <div class="table-scroll">
        <table>
          <thead>
            <tr>
              <th>{i18n.t("app.stats.tables.source")}</th>
              <th class="num">{i18n.t("app.stats.tables.calls")}</th>
              <th class="num">{i18n.t("app.stats.tables.tokens")}</th>
              <th class="num">{i18n.t("app.stats.tables.cost")}</th>
            </tr>
          </thead>
          <tbody>
            {#if report.bySource.length === 0}
              <tr><td colspan="4" class="muted">{i18n.t("app.stats.chart.empty")}</td></tr>
            {:else}
              {#each report.bySource as row (row.source)}
                <tr>
                  <td>
                    {#if row.entries && row.entries.length > 0}
                      <button
                        type="button"
                        class="expand-btn"
                        onclick={() => (expandedSources[row.source] = !expandedSources[row.source])}
                      >
                        <Icon name={expandedSources[row.source] ? "expand" : "chevronRight"} size={16} />
                        <span>{i18n.t(`app.stats.sources.${row.source}`)}</span>
                      </button>
                    {:else}
                      {i18n.t(`app.stats.sources.${row.source}`)}
                    {/if}
                  </td>
                  <td class="num mono">{formatInt(row.calls)}</td>
                  <td class="num mono" title={formatInt(totalOf(row))}>{formatTokens(totalOf(row))}</td>
                  <td class="num mono">{formatCost(row.cost)}</td>
                </tr>
                {#if expandedSources[row.source] && row.entries}
                  {#each row.entries as entry (entry.cronEntryId)}
                    <tr class="sub-row">
                      <td class="sub-label" title={entry.label}>{entry.label}</td>
                      <td class="num mono">{formatInt(entry.calls)}</td>
                      <td class="num mono" title={formatInt(totalOf(entry))}>{formatTokens(totalOf(entry))}</td>
                      <td class="num mono">{formatCost(entry.cost)}</td>
                    </tr>
                  {/each}
                {/if}
              {/each}
            {/if}
          </tbody>
        </table>
      </div>
    </section>
  {/if}
</div>
</div>

<style>
  .page-scroll {
    flex: 1;
    min-height: 0;
    width: 100%;
    overflow-y: auto;
  }
  .stats-page {
    padding: var(--space-5);
    max-width: 1120px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }
  .page-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .page-head h1 {
    margin: 0;
    font-size: 20px;
    font-weight: 600;
  }
  .range-group {
    display: inline-flex;
    background: var(--surface-1);
    border: 1px solid var(--border);
    border-radius: var(--radius-pill);
    padding: 2px;
    gap: 2px;
  }
  .seg-btn {
    border: none;
    background: transparent;
    border-radius: var(--radius-pill);
    padding: 5px 12px;
    font-size: 13px;
    font-weight: 500;
    color: var(--text-muted);
  }
  .seg-btn.active {
    background: var(--primary-container);
    color: var(--on-primary-container);
  }
  .cards-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: var(--space-3);
  }
  .stat-card {
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .stat-label {
    font-size: 12px;
    color: var(--text-muted);
    font-weight: 500;
  }
  .stat-value {
    font-size: 22px;
    font-weight: 600;
  }
  .stat-sub {
    font-size: 11px;
  }
  .panel {
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .panel h2 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
  .panel-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .chart-empty {
    margin: var(--space-3) 0;
  }
  .chart-wrap {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .usage-svg {
    width: 100%;
    height: auto;
    display: block;
  }
  .grid-line {
    stroke: var(--border);
    stroke-dasharray: 3 3;
    stroke-width: 1;
  }
  .axis-text {
    fill: var(--text-muted);
    font-size: 11px;
    font-family: var(--font-mono);
  }
  .chart-tooltip {
    padding: var(--space-2) var(--space-3);
    background: var(--surface-1);
    display: flex;
    flex-direction: column;
    gap: 6px;
    font-size: 12px;
  }
  .tt-head {
    display: flex;
    justify-content: space-between;
    gap: var(--space-3);
    flex-wrap: wrap;
  }
  .tt-series {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .tt-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .legend {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-3);
    font-size: 12px;
  }
  .legend-item {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .table-scroll {
    overflow-x: auto;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 13px;
  }
  th,
  td {
    padding: 8px 10px;
    border-bottom: 1px solid var(--border);
    text-align: left;
  }
  th {
    color: var(--text-muted);
    font-weight: 500;
    font-size: 12px;
  }
  .num {
    text-align: right;
    white-space: nowrap;
  }
  .expand-btn {
    border: none;
    background: transparent;
    padding: 0;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-weight: 500;
  }
  .sub-row td {
    background: var(--surface-1);
    font-size: 12px;
  }
  .sub-label {
    padding-left: 28px;
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
</style>
