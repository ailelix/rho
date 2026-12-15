import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = join(import.meta.dir, "..");
const srcDir = join(root, "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
}

function moduleOf(absFile: string): string {
  const rel = relative(srcDir, absFile).replace(/\\/g, "/");
  const parts = rel.split("/");
  if (parts.length === 1) return rel;
  if (parts[0] === "platforms" && parts.length >= 2) {
    return `platforms/${parts[1]}`;
  }
  return parts[0]!;
}

function resolveRelativeImport(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    base.replace(/\.js$/, ".ts"),
    `${base}.ts`,
    join(base, "index.ts"),
  ];
  for (const c of candidates) {
    if (existsSync(c) && statSync(c).isFile() && c.endsWith(".ts") && c.startsWith(srcDir)) {
      return c;
    }
  }
  return null;
}

type Layer = "base" | "foundation" | "domain" | "gateway" | "features" | "platforms" | "app";

const MODULE_LAYER: Record<string, Layer> = {
  "log.ts": "base",
  "preamble.ts": "base",
  "assets.d.ts": "base",
  utils: "base",
  i18n: "base",
  extensions: "base",
  config: "foundation",
  store: "foundation",
  models: "domain",
  approval: "domain",
  memory: "domain",
  mcp: "domain",
  acp: "domain",
  a2a: "domain",
  search: "domain",
  skills: "domain",
  speech: "domain",
  reflect: "domain",
  engine: "domain",
  undo: "domain",
  gateway: "gateway",
  cron: "features",
  install: "features",
  "platforms/shared": "platforms",
  "platforms/discord": "platforms",
  "platforms/telegram": "platforms",
  "platforms/slack": "platforms",
  "platforms/matrix": "platforms",
  "platforms/qq": "platforms",
  "platforms/a2a": "platforms",
  tui: "platforms",
  web: "platforms",
  app: "app",
  "main.ts": "app",
  setup: "app",
};

function isEdgeAllowed(fromMod: string, toMod: string): boolean {
  if (fromMod === toMod) return true;
  const fromLayer = MODULE_LAYER[fromMod];
  const toLayer = MODULE_LAYER[toMod];
  if (!fromLayer || !toLayer) return false;

  // setup/ (the wizard) is imported only by app/ and main.ts.
  if (toMod === "setup") return fromMod === "app" || fromMod === "main.ts";

  switch (fromLayer) {
    case "base":
      return toLayer === "base";
    case "foundation":
      if (fromMod === "config") return toLayer === "base";
      return toLayer === "base" || toMod === "config";
    case "domain":
      return toLayer === "base" || toLayer === "foundation" || toLayer === "domain";
    case "gateway":
      return toLayer === "base" || toLayer === "foundation" || toLayer === "domain";
    case "features":
      return toLayer === "base" || toLayer === "foundation" || toLayer === "domain" || toLayer === "gateway";
    case "platforms":
      if (toLayer === "platforms") {
        // Platforms may import shared platform helpers, never another platform's own directory.
        return fromMod !== "platforms/shared" && toMod === "platforms/shared";
      }
      return toLayer === "base" || toLayer === "foundation" || toLayer === "domain" || toLayer === "gateway" || toLayer === "features";
    case "app":
      return true;
  }
}

function findCycles(adj: Map<string, Set<string>>): string[][] {
  const state = new Map<string, number>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  function dfs(u: string) {
    state.set(u, 1);
    stack.push(u);
    for (const v of [...(adj.get(u) ?? [])].sort()) {
      const s = state.get(v) ?? 0;
      if (s === 1) {
        cycles.push([...stack.slice(stack.indexOf(v)), v]);
      } else if (s === 0) {
        dfs(v);
      }
    }
    stack.pop();
    state.set(u, 2);
  }
  for (const n of [...adj.keys()].sort()) {
    if ((state.get(n) ?? 0) === 0) dfs(n);
  }
  return cycles;
}

function scanGraph() {
  const files = sources(srcDir);
  const importRe = /\b(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;
  const fileAdj = new Map<string, Set<string>>();
  const modAdj = new Map<string, Set<string>>();
  const modEdges = new Set<string>();
  const unknownModules = new Set<string>();

  for (const file of files) {
    const fRel = relative(srcDir, file).replace(/\\/g, "/");
    const fMod = moduleOf(file);
    if (!(fMod in MODULE_LAYER)) unknownModules.add(fMod);
    if (!fileAdj.has(fRel)) fileAdj.set(fRel, new Set());
    if (!modAdj.has(fMod)) modAdj.set(fMod, new Set());

    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(importRe)) {
      const spec = m[1] ?? m[2] ?? m[3]!;
      const target = resolveRelativeImport(file, spec);
      if (!target) continue;
      const tRel = relative(srcDir, target).replace(/\\/g, "/");
      const tMod = moduleOf(target);
      if (!(tMod in MODULE_LAYER)) unknownModules.add(tMod);
      fileAdj.get(fRel)!.add(tRel);
      if (fMod !== tMod) {
        modEdges.add(`${fMod} -> ${tMod}`);
        modAdj.get(fMod)!.add(tMod);
      }
    }
  }

  return { fileAdj, modAdj, modEdges, unknownModules };
}

test("architecture: every src module is mapped to a layer", () => {
  const { unknownModules } = scanGraph();
  expect([...unknownModules].sort()).toEqual([]);
});

test("architecture: every module edge obeys the layering rules", () => {
  const { modEdges } = scanGraph();
  const violations = [...modEdges]
    .filter((edge) => {
      const [from, to] = edge.split(" -> ");
      return !isEdgeAllowed(from!, to!);
    })
    .sort();
  expect(violations).toEqual([]);
});

test("architecture: no file-level cycles", () => {
  const { fileAdj } = scanGraph();
  expect(findCycles(fileAdj)).toEqual([]);
});

test("architecture: no module-level cycles", () => {
  const { modAdj } = scanGraph();
  expect(findCycles(modAdj)).toEqual([]);
});
