import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildWeb } from "./scripts/build-web.ts";
import { writeNotices } from "./scripts/notices.ts";

// Packagers pass --no-web to use the committed WebUI build instead of running Vite (and its native bindings).
if (!process.argv.includes("--no-web")) buildWeb();

type CompileOptions = NonNullable<Parameters<typeof Bun.build>[0]>["compile"];

const ALL_TARGETS = ["bun-linux-x64", "bun-linux-arm64"] as const;
const all = process.argv.includes("--all");
const targets = all ? [...ALL_TARGETS] : [process.env.TARGET ?? "bun-linux-x64"];

// Embed the root package version into pkg/package.json (pi reads name/version from it).
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const pkg = JSON.parse(readFileSync("pkg/package.json", "utf8"));
pkg.version = version;
writeFileSync("pkg/package.json", JSON.stringify(pkg) + "\n");

const NOTICES = "dist/THIRD_PARTY_NOTICES.md";
mkdirSync("dist", { recursive: true });
writeNotices(".", NOTICES);
console.log(NOTICES);

for (const target of targets) {
  const suffix = target.replace(/^bun-/, "");
  const out = `dist/rho-${suffix}`;
  const r = await Bun.build({
    entrypoints: ["./src/main.ts", "./src/extensions/codemode/worker.ts", "./src/utils/image-resize-worker.ts"],
    root: ".",
    target: "bun",
    naming: { asset: "[dir]/[name].[ext]" },
    // Bun's compile options take a target union its own types narrow; the value is the documented one.
    compile: { target, outfile: out, autoloadDotenv: false, autoloadBunfig: false } as CompileOptions,
  });
  if (!r.success) {
    for (const l of r.logs) console.error(l);
    process.exit(1);
  }
  for (const o of r.outputs) console.log(o.path, o.size ?? "");

  if (all) {
    const tarball = `dist/rho-${suffix}.tar.gz`;
    const stage = mkdtempSync(join(tmpdir(), `rho-release-${suffix}-`));
    try {
      const bin = join(stage, "rho");
      copyFileSync(out, bin);
      chmodSync(bin, 0o755);
      copyFileSync("example.toml", join(stage, "example.toml"));
      copyFileSync("LICENSE", join(stage, "LICENSE"));
      const tar = Bun.spawnSync(["tar", "-czf", tarball, "-C", stage, "rho", "example.toml", "LICENSE"]);
      if (tar.exitCode !== 0) {
        console.error(tar.stderr.toString());
        process.exit(tar.exitCode || 1);
      }
      // An existing tarball keeps its mode when overwritten, so set it: a release file must not be world-writable.
      chmodSync(tarball, 0o644);
      console.log(tarball);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}
