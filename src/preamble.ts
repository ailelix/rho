// Must be the first import of main.ts: runs before any pi module evaluates.
import { restoreSandboxEnv } from "../node_modules/@earendil-works/pi-coding-agent/dist/bun/restore-sandbox-env.js";
import pkgJsonPath from "../pkg/package.json" with { type: "file" };
import photonWasmPath from "../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" with { type: "file" };
import { dirname } from "node:path";
import fs from "node:fs";

restoreSandboxEnv();
process.env.PI_PACKAGE_DIR = dirname(pkgJsonPath as unknown as string);
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PI_TELEMETRY = "0";

// photon-node reads its wasm from the build machine's absolute path; serve the embedded copy instead.
const originalRead = fs.readFileSync.bind(fs);
(fs as any).readFileSync = (file: any, ...rest: any[]) =>
  typeof file === "string" && file.endsWith("photon_rs_bg.wasm") ? originalRead(photonWasmPath, ...rest) : originalRead(file, ...rest);
