/**
 * The providers' model lists from `GET /api/models`, shared by every picker on the page. The server refreshes a
 * stale list before answering; `load(true)` asks it to fetch again now.
 */
import type { CatalogModel, CatalogProvider } from "../../../src/models/catalog.ts";
import { apiGet } from "./api.ts";
import { listsNeedReload } from "./model-cache.ts";

export type { CatalogModel, CatalogProvider };

export class ModelLists {
  providers = $state<CatalogProvider[]>([]);
  loading = $state(false);
  error = $state("");
  private loadedAt: number | undefined;
  private invalidated = false;
  /** Bumped by invalidate(): a request that started before it does not count as fresh. */
  private generation = 0;
  private pending: Promise<void> | undefined;

  constructor(private readonly endpoint = "/api/models") {}

  /**
   * Loads when never loaded, older than the server catalog's max age, or invalidated by a save; `force` also asks
   * the server to fetch the providers' lists again. Concurrent callers share the request.
   */
  load(force = false): Promise<void> {
    // A save invalidated the lists while an older request was out: load again once it is done.
    if (this.pending) return this.invalidated ? this.pending.then(() => this.load()) : this.pending;
    if (!force && !listsNeedReload({ loadedAt: this.loadedAt, now: Date.now(), invalidated: this.invalidated })) {
      return Promise.resolve();
    }
    const generation = this.generation;
    this.loading = true;
    this.error = "";
    this.pending = apiGet<{ providers: CatalogProvider[] }>(`${this.endpoint}${force ? "?refresh=1" : ""}`)
      .then((r) => {
        this.providers = r.providers;
        this.loadedAt = Date.now();
        if (generation === this.generation) this.invalidated = false;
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

  /** The next load fetches again, even if the lists are fresh. */
  invalidate(): void {
    this.invalidated = true;
    this.generation++;
  }
}

/** Marks every list stale and loads the shared ones again, after a save changed providers, models or keys. */
export function reloadModelLists(): void {
  for (const lists of [modelLists, decisionModelLists]) lists.invalidate();
  void modelLists.load();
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
