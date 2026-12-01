/**
 * THIRD_PARTY_NOTICES for a release: every package that can end up in the rho executable, with its license text.
 * The list walks the dependency graph from the runtime dependencies and from the packages the WebUI imports, so it
 * may name a package the bundler later drops; a notice too many is harmless, one too few is not.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What `web/src` imports; their dependency graphs are what Vite can bundle into the WebUI. */
const WEB_ROOTS = ["katex", "marked", "mermaid", "shiki", "svelte"];

const LICENSE_FILE = /^(licen[cs]e|copying|notice)([-._].*)?$/i;

interface Pkg {
  name: string;
  version: string;
  license: string;
  repository?: string;
  author?: string;
  texts: { file: string; text: string }[];
}

function findPackageJson(name: string, from: string): string | undefined {
  for (let dir = from; ; dir = dirname(dir)) {
    const p = join(dir, "node_modules", name, "package.json");
    if (existsSync(p)) return p;
    if (dirname(dir) === dir) return undefined;
  }
}

function licenseOf(pkg: Record<string, unknown>): string {
  const l = pkg.license ?? pkg.licenses;
  if (typeof l === "string") return l;
  if (Array.isArray(l)) return l.map((x) => (typeof x === "string" ? x : (x as { type?: string }).type ?? "?")).join(" OR ");
  if (l && typeof l === "object") return (l as { type?: string }).type ?? "UNKNOWN";
  return "UNKNOWN";
}

function repoOf(pkg: Record<string, unknown>): string | undefined {
  const r = pkg.repository;
  const url = typeof r === "string" ? r : (r as { url?: string } | undefined)?.url;
  if (!url) return undefined;
  if (/^[\w.-]+\/[\w.-]+$/.test(url)) return `https://github.com/${url}`;
  return url.replace(/^git\+/, "").replace(/^github:/, "https://github.com/").replace(/^git:\/\//, "https://").replace(/\.git$/, "");
}

function authorOf(pkg: Record<string, unknown>): string | undefined {
  const a = pkg.author;
  return typeof a === "string" ? a : (a as { name?: string } | undefined)?.name;
}

/** A package with no `license` field: name the license its own file states, when it is a common one. */
function guessLicense(texts: { text: string }[]): string {
  const t = texts.map((x) => x.text).join("\n");
  if (/^(the )?mit license/im.test(t)) return "MIT";
  if (/apache license,?\s+version 2\.0/i.test(t)) return "Apache-2.0";
  if (/^isc license/im.test(t)) return "ISC";
  return "UNKNOWN";
}

/** Every package reachable from `roots` through `dependencies` and installed `optionalDependencies`. */
export function collectPackages(rootDir: string, roots: string[]): Pkg[] {
  const seen = new Map<string, Pkg>();
  const walk = (name: string, from: string) => {
    const pj = findPackageJson(name, from);
    if (!pj) return; // an optional dependency for another platform
    const raw = JSON.parse(readFileSync(pj, "utf8")) as Record<string, unknown>;
    const key = `${raw.name}@${raw.version}`;
    if (seen.has(key)) return;
    const dir = dirname(pj);
    const texts = readdirSync(dir)
      .filter((f) => LICENSE_FILE.test(f))
      .sort()
      .map((file) => ({ file, text: readFileSync(join(dir, file), "utf8").trim() }));
    const declared = licenseOf(raw);
    const license = declared === "UNKNOWN" ? guessLicense(texts) : declared;
    seen.set(key, { name: String(raw.name), version: String(raw.version), license, repository: repoOf(raw), author: authorOf(raw), texts });
    for (const dep of Object.keys({ ...(raw.dependencies as object), ...(raw.optionalDependencies as object) })) walk(dep, dir);
  };
  for (const r of roots) walk(r, rootDir);
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

function bunSection(bunVersion: string): string {
  return [
    "## Bun runtime",
    "",
    `The rho executable is built with \`bun build --compile\` and contains the Bun ${bunVersion} runtime.`,
    "Bun is MIT licensed (https://github.com/oven-sh/bun).",
    "It statically links JavaScriptCore and WebKit (LGPL-2), tinycc (LGPL-2.1) and other libraries;",
    "the full list and their licenses are at https://bun.sh/docs/project/licensing.",
    "Source for Bun's WebKit fork, and how to rebuild Bun against a modified copy: https://github.com/oven-sh/WebKit",
  ].join("\n");
}

export function renderNotices(rootDir: string, bunVersion: string): string {
  const root = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
  const pkgs = collectPackages(rootDir, [...Object.keys(root.dependencies ?? {}), ...WEB_ROOTS]);
  const out = [
    "# Third-party notices",
    "",
    "rho is MIT licensed (see LICENSE). The rho executable also contains the software below, under its own licenses.",
    "",
    bunSection(bunVersion),
    "",
    "## Packages",
    "",
    ...pkgs.map((p) => `- ${p.name}@${p.version}: ${p.license}`),
  ];
  // A license text many packages share (the Apache-2.0 text, say) is written once, in the appendix, and referred to.
  const textIds = new Map<string, number>();
  const idOf = (text: string) => {
    if (!textIds.has(text)) textIds.set(text, textIds.size + 1);
    return textIds.get(text)!;
  };
  for (const p of pkgs) {
    out.push("", `### ${p.name}@${p.version}`, "", `- License: ${p.license}`);
    if (p.author) out.push(`- Author: ${p.author}`);
    if (p.repository) out.push(`- Source: ${p.repository}`);
    if (!p.texts.length) out.push(`- No license file in the package; the standard text applies: https://spdx.org/licenses/${p.license}.html`);
    for (const t of p.texts) out.push(`- ${t.file}: see [T${idOf(t.text)}](#t${idOf(t.text)})`);
  }
  out.push("", "## License texts");
  for (const [text, id] of textIds) out.push("", `### T${id}`, "", "```text", text, "```");
  return out.join("\n") + "\n";
}

export function writeNotices(rootDir: string, outFile: string, bunVersion: string = Bun.version): void {
  writeFileSync(outFile, renderNotices(rootDir, bunVersion));
}

if (import.meta.main) {
  const out = process.argv[2] ?? join("dist", "THIRD_PARTY_NOTICES.md");
  writeNotices(join(import.meta.dir, ".."), out);
  console.log(out);
}
