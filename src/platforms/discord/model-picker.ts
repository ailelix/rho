/**
 * `/model` with no argument on Discord: a message with a provider select, a model select (25 a page), and buttons to
 * page, type a model, refresh the lists and reset. Every pick ends as the `/model <ref>` command text, so the
 * command does the switching exactly as it does when typed.
 *
 * The view is built here, without a client, so it can be tested; the platform keeps each picker's state.
 */
import { bareRef, formatModelFacts, pageCount, type PickerState } from "../shared/model-list.ts";

export const PICKER_PAGE = 25;

export type PickerAction = "prov" | "model" | "prev" | "next" | "type" | "refresh" | "reset";
const ACTIONS: readonly PickerAction[] = ["prov", "model", "prev", "next", "type", "refresh", "reset"];

export const pickerId = (id: string, action: PickerAction): string => `mp:${id}:${action}`;
export const pickerModalId = (id: string): string => `mpmodal:${id}`;

export function parsePickerId(customId: string): { id: string; action: PickerAction } | undefined {
  const m = /^mp:([0-9a-z]+):([a-z]+)$/.exec(customId);
  if (!m || !(ACTIONS as readonly string[]).includes(m[2]!)) return undefined;
  return { id: m[1]!, action: m[2] as PickerAction };
}

const cut = (s: string, max = 100): string => (s.length <= max ? s : `${s.slice(0, max - 1)}…`);

/** The message: what is in use, then the selects and the buttons (raw component JSON, as discord.js takes it). */
export function pickerMessage(id: string, s: PickerState): { content: string; components: unknown[] } {
  const prov = s.providers[s.provider];
  const pages = pageCount(prov, PICKER_PAGE);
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
            const d = formatModelFacts(m);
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
