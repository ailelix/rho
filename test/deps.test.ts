import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
}

/** The package an import specifier loads, including a relative path into node_modules; undefined for built-ins and local files. */
function packageOf(spec: string): string | undefined {
  if (spec.startsWith("node:") || spec.startsWith("bun:") || spec === "bun") return undefined; // "bun" is the runtime's own module
  const viaNodeModules = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(spec);
  if (viaNodeModules) return viaNodeModules[1];
  if (spec.startsWith(".") || spec.startsWith("/")) return undefined;
  return spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
}

test("every package src/ imports is a declared dependency, pinned to the installed version", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Record<string, string> };
  const used = new Set<string>();
  const importRe = /\b(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;
  for (const file of sources(join(root, "src"))) {
    for (const m of readFileSync(file, "utf8").matchAll(importRe)) {
      const name = packageOf(m[1] ?? m[2] ?? m[3]!);
      if (name) used.add(name);
    }
  }
  expect([...used].filter((name) => !(name in pkg.dependencies)).sort()).toEqual([]);
  for (const [name, version] of Object.entries(pkg.dependencies)) {
    const installed = (JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")) as { version: string }).version;
    expect(`${name}@${version}`).toBe(`${name}@${installed}`);
  }
});
