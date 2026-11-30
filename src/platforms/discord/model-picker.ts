/**
 * `/model` with no argument on Discord: a message with a provider select, a model select (25 a page), and buttons to
 * page, type a model, refresh the lists and reset. Every pick ends as the `/model <ref>` command text, so the
 * command does the switching exactly as it does when typed.
 *
 * The view is built here, without a client, so it can be tested; the platform keeps each picker's state.
 */
import type { CatalogModel, CatalogProvider } from "../../models/catalog.ts";

export const PICKER_PAGE = 25;
/** A picker stops answering after this; its message says to run /model again. */
export const PICKER_TTL_MS = 15 * 60_000;

export interface PickerState {
  current: string;
  providers: CatalogProvider[];
  /** Index into providers. */
  provider: number;
  page: number;
}

export type PickerAction = "prov" | "model" | "prev" | "next" | "type" | "refresh" | "reset";
const ACTIONS: readonly PickerAction[] = ["prov", "model", "prev", "next", "type", "refresh", "reset"];

export const pickerId = (id: string, action: PickerAction): string => `mp:${id}:${action}`;
export const pickerModalId = (id: string): string => `mpmodal:${id}`;

export function parsePickerId(customId: string): { id: string; action: PickerAction } | undefined {
  const m = /^mp:([0-9a-z]+):([a-z]+)$/.exec(customId);
  if (!m || !(ACTIONS as readonly string[]).includes(m[2]!)) return undefined;
  return { id: m[1]!, action: m[2] as PickerAction };
}

/** A ref without its thinking level (`:high`), as the lists name models. */
export const bareRef = (ref: string): string => ref.replace(/:(?:off|minimal|low|medium|high|xhigh|max)$/, "");

const cut = (s: string, max = 100): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

function tokens(n: number): string {
  if (n >= 1_000_000) return `${Number((n / 1_000_000).toFixed(2))}M`;
  if (n >= 1_000) return `${Number((n / 1_000).toFixed(n >= 100_000 ? 0 : 1))}K`;
  return String(n);
}

/** A model's one-line facts for its option: context window and vision. */
function facts(m: CatalogModel): string | undefined {
  const parts = [m.contextWindow ? `${tokens(m.contextWindow)} context` : "", m.vision ? "vision" : "", m.reasoning ? "reasoning" : ""].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export function pageCount(p: CatalogProvider | undefined): number {
  return Math.max(1, Math.ceil((p?.models.length ?? 0) / PICKER_PAGE));
}

/** The model a select value names: its index in the provider's whole list. */
export function modelAt(s: PickerState, value: string): CatalogModel | undefined {
  const i = Number(value);
  return Number.isInteger(i) ? s.providers[s.provider]?.models[i] : undefined;
}

/** A provider picked again by id after a refresh, so the owner stays where they were. */
export function keepProvider(next: CatalogProvider[], prevId: string | undefined): number {
  const i = prevId ? next.findIndex((p) => p.id === prevId) : -1;
  return i >= 0 ? i : 0;
}

/** The message: what is in use, then the selects and the buttons (raw component JSON, as discord.js takes it). */
export function pickerMessage(id: string, s: PickerState): { content: string; components: unknown[] } {
  const prov = s.providers[s.provider];
  const pages = pageCount(prov);
  const page = Math.min(Math.max(0, s.page), pages - 1);
  const lines = [`🤖 Model: **${s.current}**`];
  if (!s.providers.length) lines.push("No provider with credentials has models to list. Type one, or set a provider up first.");
  else lines.push("Pick a provider, then a model, or type one.");
  if (prov?.error) lines.push(`⚠️ ${prov.id}: ${cut(prov.error, 300)}`);

  const components: unknown[] = [];
  if (s.providers.length) {
    components.push({
      type: 1,
      components: [{
        type: 3,
        custom_id: pickerId(id, "prov"),
        placeholder: "Provider",
        options: s.providers.slice(0, 25).map((p, i) => ({
          label: cut(p.name === p.id ? p.id : `${p.name} (${p.id})`),
          value: String(i),
          description: cut(`${p.models.length} models${p.error ? " · list failed" : ""}`),
          default: i === s.provider,
        })),
      }],
    });
    const models = prov?.models.slice(page * PICKER_PAGE, (page + 1) * PICKER_PAGE) ?? [];
    components.push({
      type: 1,
      components: [{
        type: 3,
        custom_id: pickerId(id, "model"),
        placeholder: models.length ? cut(`Model — page ${page + 1} of ${pages}`) : "This provider lists no models",
        // A select needs an option even when disabled.
        options: models.length
          ? models.map((m, i) => {
            const d = facts(m);
            return {
              label: cut(m.id),
              value: String(page * PICKER_PAGE + i),
              ...(d ? { description: cut(d) } : {}),
              default: m.ref === bareRef(s.current),
            };
          })
          : [{ label: "none", value: "none" }],
        disabled: !models.length,
      }],
    });
  }
  components.push({
    type: 1,
    components: [
      { type: 2, style: 2, label: "◀", custom_id: pickerId(id, "prev"), disabled: page <= 0 },
      { type: 2, style: 2, label: "▶", custom_id: pickerId(id, "next"), disabled: page >= pages - 1 },
      { type: 2, style: 1, label: "Type a model", custom_id: pickerId(id, "type") },
      { type: 2, style: 2, label: "Refresh", custom_id: pickerId(id, "refresh") },
      { type: 2, style: 4, label: "Reset", custom_id: pickerId(id, "reset") },
    ],
  });
  return { content: lines.join("\n"), components };
}
