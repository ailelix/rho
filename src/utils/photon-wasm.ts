import photonWasmPath from "../../node_modules/@silvia-odwyer/photon-node/photon_rs_bg.wasm" with { type: "file" };
import fs from "node:fs";

// photon-node reads its wasm from the build machine's absolute path; serve the embedded copy instead.
// Each thread has its own `fs`, so the main thread and the image resize worker both import this first.
const originalRead = fs.readFileSync.bind(fs);
(fs as any).readFileSync = (file: any, ...rest: any[]) =>
  typeof file === "string" && file.endsWith("photon_rs_bg.wasm") ? originalRead(photonWasmPath, ...rest) : originalRead(file, ...rest);
