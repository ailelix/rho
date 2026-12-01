/**
 * Every model the configured providers serve, for the model pickers and `/model`'s completion.
 *
 * Built-in providers list pi's catalog, which `runtime.refresh` updates from pi.dev (OpenRouter's is narrowed to
 * what the key can use). A custom provider with an OpenAI-style api is asked for `GET {base_url}/models`. Its
 * answer is kept in discovered-models.json and written into models.json, so a fetched model is usable at once
 * without a [models] entry.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { RhoConfig } from "../config/load.ts";
import { log as defaultLog, type Logger } from "../log.ts";
import { readDiscovered, writeDiscovered, type DiscoveredLists, type DiscoveredModel } from "./discovered.ts";

export interface CatalogModel {
  id: string;
  /** `provider/id`, what `/model` and a role take. */
  ref: string;
  name?: string;
  contextWindow?: number;
  vision?: boolean;
  reasoning?: boolean;
}

export interface CatalogProvider {
  id: string;
  name: string;
  /** A `[providers.<id>]` pi does not know; its list comes from its own `/models`. */
  custom: boolean;
  models: CatalogModel[];
  /** When this provider's list was last fetched (ms), when it was. */
  fetchedAt?: number;
  /** Why the last fetch failed, or why there is none. */
  error?: string;
}

/** The apis whose servers answer `GET {base_url}/models` in OpenAI's shape. */
const OPENAI_STYLE = new Set(["openai-completions", "openai-responses"]);
export const CATALOG_MAX_AGE_MS = 10 * 60_000;
const FETCH_TIMEOUT_MS = 15_000;

/** An OpenAI-style `/models` answer (`{ data: [...] }`, or a bare array) as models; entries without an id are dropped. */
export function parseModelsResponse(body: unknown): DiscoveredModel[] {
  const list = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(list)) throw new Error("the answer has no model list");
  const out: DiscoveredModel[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const o = raw as Record<string, unknown>;
    if (typeof o.id !== "string" || !o.id || seen.has(o.id)) continue;
    seen.add(o.id);
    const ctx = [o.context_length, o.context_window, o.max_context_length].find((v) => typeof v === "number" && v > 0) as number | undefined;
    const modalities = (o.architecture as { input_modalities?: unknown } | undefined)?.input_modalities;
    const vision = Array.isArray(modalities) ? modalities.includes("image") : undefined;
    out.push({
      id: o.id,
      ...(typeof o.name === "string" && o.name && o.name !== o.id ? { name: o.name } : {}),
      ...(ctx ? { contextWindow: ctx } : {}),
      ...(vision !== undefined ? { vision } : {}),
    });
  }
  return out;
}

export interface ModelCatalogOptions {
  runtime: ModelRuntime;
  providers: RhoConfig["providers"];
  agentDir: string;
  /** Provider ids pi knows by itself; the rest of `providers` are custom. */
  builtinIds: ReadonlySet<string>;
  /** Rewrites models.json from the config, which reads discovered-models.json back in. */
  rewriteModelsJson(): Promise<void>;
  fetch?: typeof fetch;
  now?(): number;
  maxAgeMs?: number;
  log?: Logger;
}

export class ModelCatalog {
  private discovered: DiscoveredLists;
  private readonly errors = new Map<string, string>();
  private lastRefresh: number | undefined;
  private inflight: Promise<void> | undefined;
  private cachedDecisions: CatalogProvider[] | undefined;
  private lastDecisionRefresh: number | undefined;
  private decisionInflight: Promise<CatalogProvider[]> | undefined;

  constructor(private readonly o: ModelCatalogOptions) {
    this.discovered = readDiscovered(o.agentDir);
  }

  private get now(): number {
    return this.o.now?.() ?? Date.now();
  }

  private customIds(): string[] {
    return Object.keys(this.o.providers).filter((id) => !this.o.builtinIds.has(id));
  }

  /** The providers to list: custom ones first, in config order, then built-ins with credentials, by id. */
  list(): CatalogProvider[] {
    const rt = this.o.runtime;
    const names = new Map(rt.getProviders().map((p) => [p.id, p.name]));
    const custom = this.customIds();
    const builtin = rt
      .getProviders()
      .map((p) => p.id)
      .filter((id) => this.o.builtinIds.has(id) && rt.getProviderAuthStatus(id).configured)
      .sort((a, b) => a.localeCompare(b));
    return [...custom, ...builtin].map((id) => {
      const isCustom = custom.includes(id);
      const models = rt.getModels(id).map((m): CatalogModel => ({
        id: m.id,
        ref: `${id}/${m.id}`,
        ...(m.name && m.name !== m.id ? { name: m.name } : {}),
        ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
        vision: m.input.includes("image"),
        ...(m.reasoning ? { reasoning: true } : {}),
      }));
      const fetchedAt = isCustom ? this.discovered[id]?.fetchedAt : undefined;
      const error = this.errors.get(id) ?? (isCustom && !rt.getProviderAuthStatus(id).configured ? "no credentials" : undefined);
      return {
        id,
        name: names.get(id) ?? id,
        custom: isCustom,
        models,
        ...(fetchedAt ? { fetchedAt } : {}),
        ...(error ? { error } : {}),
      };
    });
  }

  /** True when the last refresh is older than the max age (or there was none). */
  stale(): boolean {
    return this.lastRefresh === undefined || this.now - this.lastRefresh >= (this.o.maxAgeMs ?? CATALOG_MAX_AGE_MS);
  }

  /** Starts a refresh in the background when the lists are stale; failures are logged, never thrown. */
  refreshIfStale(): void {
    if (this.stale()) void this.refresh().catch(() => {});
  }

  /** The lists, refreshed first when stale (or when forced); a slow refresh is not waited for past `waitMs`. */
  async fresh(o: { force?: boolean; waitMs?: number } = {}): Promise<CatalogProvider[]> {
    if (o.force || this.stale()) {
      const done = this.refresh(o.force).catch(() => {});
      await Promise.race([done, new Promise((r) => setTimeout(r, o.waitMs ?? 8_000))]);
    }
    return this.list();
  }

  /** Fetches every list again; concurrent callers share one fetch. */
  refresh(force = false): Promise<void> {
    if (this.inflight) return this.inflight;
    if (!force && !this.stale()) return Promise.resolve();
    this.inflight = this.doRefresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async doRefresh(): Promise<void> {
    const log = this.o.log ?? defaultLog;
    const rt = this.o.runtime;
    this.lastRefresh = this.now;

    const builtin = rt
      .getProviders()
      .map((p) => p.id)
      .filter((id) => this.o.builtinIds.has(id) && rt.getProviderAuthStatus(id).configured);
    const builtinDone = builtin.length
      ? rt.refresh({ providers: builtin }).then(
          (r) => {
            for (const id of builtin) this.errors.delete(id);
            for (const [id, e] of r.errors) this.errors.set(id, e.message);
          },
          (e: unknown) => log.warn(`refreshing the built-in model catalogs failed: ${(e as Error).message}`, "models"),
        )
      : Promise.resolve();

    const custom = this.customIds().filter((id) => {
      const p = this.o.providers[id]!;
      return p.baseUrl && OPENAI_STYLE.has(p.api ?? "openai-completions");
    });
    let changed = false;
    await Promise.all(custom.map(async (id) => {
      try {
        const models = await this.fetchList(id);
        this.discovered = { ...this.discovered, [id]: { fetchedAt: this.now, models } };
        this.errors.delete(id);
        changed = true;
      } catch (e) {
        const why = (e as Error).message;
        this.errors.set(id, why);
        log.warn(`listing ${id}'s models failed: ${why}`, "models");
      }
    }));
    if (changed) {
      try {
        writeDiscovered(this.o.agentDir, this.discovered);
        await this.o.rewriteModelsJson();
        await rt.refresh({ providers: custom, allowNetwork: false });
      } catch (e) {
        log.warn(`registering fetched models failed: ${(e as Error).message}`, "models");
      }
    }
    await builtinDone;
  }

  private async fetchList(id: string): Promise<DiscoveredModel[]> {
    const p = this.o.providers[id]!;
    // pi resolves the key and the configured headers (with their $ENV values) as it would for a request.
    const auth = await this.o.runtime.getAuth(id);
    const key = auth?.auth.apiKey;
    const url = `${p.baseUrl!.replace(/\/+$/, "")}/models`;
    const res = await (this.o.fetch ?? fetch)(url, {
      headers: {
        accept: "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
        ...(auth?.auth.headers ?? {}),
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return parseModelsResponse(await res.json());
  }

  /** Lists decision models (`GET {baseUrl}/models?output_modalities=decisions`) for OpenRouter and OpenAI-style custom providers. */
  async decisionModels(o: { force?: boolean; waitMs?: number } = {}): Promise<CatalogProvider[]> {
    const stale =
      this.lastDecisionRefresh === undefined ||
      this.now - this.lastDecisionRefresh >= (this.o.maxAgeMs ?? CATALOG_MAX_AGE_MS);
    if (!o.force && !stale && this.cachedDecisions) return this.cachedDecisions;
    if (!this.decisionInflight) {
      this.decisionInflight = this.fetchDecisionModels().finally(() => {
        this.decisionInflight = undefined;
      });
    }
    const done = this.decisionInflight.catch(() => this.cachedDecisions ?? []);
    const waited = await Promise.race([
      done,
      new Promise<CatalogProvider[] | null>((r) => setTimeout(() => r(null), o.waitMs ?? 8_000)),
    ]);
    return waited ?? this.cachedDecisions ?? [];
  }

  private async fetchDecisionModels(): Promise<CatalogProvider[]> {
    const log = this.o.log ?? defaultLog;
    const rt = this.o.runtime;
    this.lastDecisionRefresh = this.now;

    const candidates: { id: string; name: string; baseUrl: string; custom: boolean }[] = [];
    const seen = new Set<string>();

    // Custom OpenAI-style providers first (in config order).
    for (const id of this.customIds()) {
      const p = this.o.providers[id]!;
      if (!p.baseUrl || !OPENAI_STYLE.has(p.api ?? "openai-completions")) continue;
      seen.add(id);
      candidates.push({ id, name: rt.getProvider(id)?.name ?? id, baseUrl: p.baseUrl, custom: true });
    }

    // Built-in openrouter (or any configured openrouter override).
    if (!seen.has("openrouter") && rt.getProviderAuthStatus("openrouter").configured) {
      const rp = rt.getProvider("openrouter");
      const baseUrl = this.o.providers.openrouter?.baseUrl ?? rp?.baseUrl;
      if (baseUrl) {
        candidates.push({ id: "openrouter", name: rp?.name ?? "OpenRouter", baseUrl, custom: false });
      }
    }

    const providers = await Promise.all(
      candidates.map(async (c): Promise<CatalogProvider> => {
        const url = `${c.baseUrl.replace(/\/+$/, "")}/models?output_modalities=decisions`;
        try {
          const auth = await rt.getAuth(c.id);
          const key = auth?.auth.apiKey;
          const res = await (this.o.fetch ?? fetch)(url, {
            headers: {
              accept: "application/json",
              ...(key ? { authorization: `Bearer ${key}` } : {}),
              ...(auth?.auth.headers ?? {}),
            },
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
          const models = parseModelsResponse(await res.json()).map((m): CatalogModel => ({
            id: m.id,
            ref: `${c.id}/${m.id}`,
            ...(m.name ? { name: m.name } : {}),
            ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
          }));
          return { id: c.id, name: c.name, custom: c.custom, models, fetchedAt: this.now };
        } catch (e) {
          const why = (e as Error).message;
          log.warn(`listing ${c.id}'s decision models failed: ${why}`, "models");
          return { id: c.id, name: c.name, custom: c.custom, models: [], error: why };
        }
      }),
    );

    this.cachedDecisions = providers;
    return providers;
  }
}

/**
 * `/model`'s completion over the lists: every word typed must appear in the ref (case aside); refs that start
 * with the text come first. `reset` is offered when it fits what was typed.
 */
export function matchModels(providers: CatalogProvider[], query: string, limit = 200): { value: string; label: string }[] {
  const q = query.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const refs = providers.flatMap((p) => p.models.map((m) => m.ref));
  const hits = refs.filter((r) => words.every((w) => r.toLowerCase().includes(w)));
  const head = hits.filter((r) => r.toLowerCase().startsWith(q));
  const rest = hits.filter((r) => !r.toLowerCase().startsWith(q));
  const out = [...head, ...rest].slice(0, limit).map((r) => ({ value: r, label: r }));
  if ("reset".startsWith(q)) out.unshift({ value: "reset", label: "reset (back to the default role's model)" });
  return out;
}
