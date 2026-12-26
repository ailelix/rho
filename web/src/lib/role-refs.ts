/** The first `@role` in the default role's model or fallback chain: default must name models, so it cannot be saved. */
export function defaultRoleRef(drafts: { name: string; model: string; fallback: string }[]): string | undefined {
  const d = drafts.find((r) => r.name === "default");
  if (!d) return undefined;
  return [d.model, ...d.fallback.split(",")].map((s) => s.trim()).find((s) => s.startsWith("@"));
}
