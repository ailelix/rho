import { readFileSync, writeFileSync } from "node:fs";
import solidPlugin from "@opentui/solid/bun-plugin";

type CompileOptions = NonNullable<Parameters<typeof Bun.build>[0]>["compile"];

const target = process.env.TARGET ?? "bun-linux-x64";
const libc = process.env.LIBC ?? "glibc";
const out = `dist/rho-${target.replace("bun-", "")}`;

// Embed the root package version into pkg/package.json (pi reads name/version from it).
const version = JSON.parse(readFileSync("package.json", "utf8")).version;
const pkg = JSON.parse(readFileSync("pkg/package.json", "utf8"));
pkg.version = version;
writeFileSync("pkg/package.json", JSON.stringify(pkg) + "\n");

const r = await Bun.build({
  entrypoints: ["./src/main.ts", "./src/extensions/codemode/worker.ts", "./src/utils/image-resize-worker.ts"],
  root: ".",
  target: "bun",
  plugins: [solidPlugin],
  // OpenTUI picks its native library at build time; the plugin compiles the JSX.
  define: { "process.env.OPENTUI_LIBC": JSON.stringify(libc) },
  naming: { asset: "[dir]/[name].[ext]" },
  // Bun's compile options take a target union its own types narrow; the value is the documented one.
  compile: { target, outfile: out, autoloadDotenv: false, autoloadBunfig: false } as CompileOptions,
});
if (!r.success) { for (const l of r.logs) console.error(l); process.exit(1); }
for (const o of r.outputs) console.log(o.path, o.size ?? "");
