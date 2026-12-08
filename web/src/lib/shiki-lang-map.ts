/** Maps glob keys like ".../langs-precompiled/dist/typescript.mjs" to "typescript"; drops "index". */
export function langLoaderMap<L>(glob: Record<string, L>): Record<string, L> {
  const out: Record<string, L> = {};
  for (const [path, loader] of Object.entries(glob)) {
    const file = path.split("/").pop() ?? "";
    if (!file.endsWith(".mjs")) continue;
    const name = file.slice(0, -4);
    if (!name || name === "index") continue;
    out[name] = loader;
  }
  return out;
}
