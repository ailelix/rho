/**
 * What the Settings → Providers tab shows: the providers rho can use, what the Add dialog offers, and what still
 * points at a provider before it is removed.
 */
import type { CatalogModel, CatalogProvider } from "../../../src/models/catalog.ts";
import type { BuiltinProviderView, CustomProviderView, RoleEntryView, SettingsSnapshot } from "../../../src/web/settings.ts";

export type ProviderRow =
  | { kind: "builtin"; provider: BuiltinProviderView }
  | { kind: "custom"; provider: CustomProviderView };

const isConfigured = (p: BuiltinProviderView) => p.configured || Boolean(p.override);
const byName = (a: BuiltinProviderView, b: BuiltinProviderView) => a.name.localeCompare(b.name);

/** Configured built-ins (a credential or an override) by name, then every custom provider by id. */
export function configuredProviders(p: SettingsSnapshot["providers"]): ProviderRow[] {
  return [
    ...p.builtins.filter(isConfigured).sort(byName).map((provider) => ({ kind: "builtin" as const, provider })),
    ...[...p.custom].sort((a, b) => a.id.localeCompare(b.id)).map((provider) => ({ kind: "custom" as const, provider })),
  ];
}

/** Built-ins not configured yet whose name or id contains every typed word (case aside), by name. */
export function addableProviders(builtins: BuiltinProviderView[], query: string): BuiltinProviderView[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return builtins
    .filter((p) => !isConfigured(p))
    .filter((p) => {
      const text = `${p.name} ${p.id}`.toLowerCase();
      return words.every((w) => text.includes(w));
    })
    .sort(byName);
}

/** "role <name>" for roles whose model or fallback uses the provider, then "model <ref>" for its model overrides. */
export function providerReferences(id: string, roles: RoleEntryView[], models: { ref: string }[]): string[] {
  const uses = (ref: string) => ref.startsWith(`${id}/`);
  return [
    ...roles.filter((r) => uses(r.model) || r.fallback.some(uses)).map((r) => `role ${r.name}`),
    ...models.filter((m) => uses(m.ref)).map((m) => `model ${m.ref}`),
  ];
}

/** The catalog's entry for a model ref, to prefill a model override's context window and vision. */
export function catalogModel(providers: CatalogProvider[], ref: string): CatalogModel | undefined {
  const r = ref.trim();
  for (const p of providers) {
    const m = p.models.find((x) => x.ref === r);
    if (m) return m;
  }
  return undefined;
}
