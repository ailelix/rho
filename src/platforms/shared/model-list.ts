import type { CatalogModel, CatalogProvider } from "../../models/catalog.ts";

/** A picker stops answering after this; its message says to run /model again. */
export const PICKER_TTL_MS = 15 * 60_000;

export interface PickerState {
  current: string;
  providers: CatalogProvider[];
  /** Index into providers. */
  provider: number;
  page: number;
}

/** A ref without its thinking level (`:high`), as the lists name models. */
export const bareRef = (ref: string): string => ref.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/, "");

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1_000) return `${Number((n / 1_000).toFixed(n >= 100_000 ? 0 : 1))}K`;
  return String(n);
}

/** A model's one-line facts: context window, vision and reasoning. */
export function formatModelFacts(m: CatalogModel): string | undefined {
  const parts = [
    m.contextWindow ? `${formatTokens(m.contextWindow)} context` : "",
    m.vision ? "vision" : "",
    m.reasoning ? "reasoning" : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export function pageCount(p: CatalogProvider | undefined, pageSize = 25): number {
  return Math.max(1, Math.ceil((p?.models.length ?? 0) / pageSize));
}

/** The model an index value names in the current provider's whole list. */
export function modelAt(s: PickerState, value: string): CatalogModel | undefined {
  const i = Number(value);
  return Number.isInteger(i) ? s.providers[s.provider]?.models[i] : undefined;
}

/** A provider picked again by id after a refresh, so the owner stays where they were. */
export function keepProvider(next: CatalogProvider[], prevId: string | undefined): number {
  const i = prevId ? next.findIndex((p) => p.id === prevId) : -1;
  return i >= 0 ? i : 0;
}

/**
 * A numbered text list of available models for platforms without an interactive picker (Slack, Matrix).
 * Answered on a bare `/model`; `/model <provider/model>` switches.
 */
export function formatModelList(providers: readonly CatalogProvider[], current: string, commandPrefix = "/model"): string {
  const lines: string[] = [`🤖 Model: **${current}**`];
  const bareCurrent = bareRef(current);

  if (!providers.length) {
    lines.push("", "No provider with credentials has models to list.", `Use \`${commandPrefix} <provider/model>\` or \`${commandPrefix} reset\`.`);
    return lines.join("\n");
  }

  let idx = 1;
  for (const p of providers) {
    const label = p.name === p.id ? p.id : `${p.name} (${p.id})`;
    lines.push("", `**${label}**`);
    if (p.error) lines.push(`⚠️ ${p.id}: ${p.error}`);
    if (!p.models.length) {
      lines.push("_(no models listed)_");
      continue;
    }
    for (const m of p.models) {
      const facts = formatModelFacts(m);
      const curMark = m.ref === bareCurrent ? " *(current)*" : "";
      lines.push(`${idx}. \`${m.ref}\`${facts ? ` — ${facts}` : ""}${curMark}`);
      idx++;
    }
  }
  lines.push("", `Switch with \`${commandPrefix} <provider/model>\` or \`${commandPrefix} reset\`.`);
  return lines.join("\n");
}
