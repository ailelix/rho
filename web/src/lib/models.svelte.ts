/**
 * The providers' model lists from `GET /api/models`, shared by every picker on the page. The server refreshes a
 * stale list before answering; `load(true)` asks it to fetch again now.
 */
import type { CatalogModel, CatalogProvider } from "../../../src/models/catalog.ts";
import { apiGet } from "./api.ts";

export type { CatalogModel, CatalogProvider };

export class ModelLists {
  providers = $state<CatalogProvider[]>([]);
  loading = $state(false);
  error = $state("");
  private loaded = false;
  private pending: Promise<void> | undefined;

  constructor(private readonly endpoint = "/api/models") {}

  /** Loads once per page (or again when forced); concurrent callers share the request. */
  load(force = false): Promise<void> {
    if (this.pending) return this.pending;
    if (this.loaded && !force) return Promise.resolve();
    this.loading = true;
    this.error = "";
    this.pending = apiGet<{ providers: CatalogProvider[] }>(`${this.endpoint}${force ? "?refresh=1" : ""}`)
      .then((r) => {
        this.providers = r.providers;
        this.loaded = true;
      })
      .catch((e: unknown) => {
        this.error = e instanceof Error ? e.message : String(e);
      })
      .finally(() => {
        this.loading = false;
        this.pending = undefined;
      });
    return this.pending;
  }
}

export const modelLists = new ModelLists("/api/models");
export const decisionModelLists = new ModelLists("/api/models/decisions");

/** Every typed word must appear in the ref (case aside); refs that start with the text come first. */
export function filterModels(providers: CatalogProvider[], query: string): { provider: CatalogProvider; models: CatalogModel[] }[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const groups: { provider: CatalogProvider; models: CatalogModel[] }[] = [];
  for (const p of providers) {
    const hits = p.models.filter((m) => words.every((w) => m.ref.toLowerCase().includes(w)));
    const head = hits.filter((m) => m.ref.toLowerCase().startsWith(q));
    const rest = hits.filter((m) => !m.ref.toLowerCase().startsWith(q));
    if (hits.length || (!q && p.error)) groups.push({ provider: p, models: [...head, ...rest] });
  }
  return groups;
}
