// Must be the first import of main.ts: runs before any pi module evaluates.
import { restoreSandboxEnv } from "../node_modules/@earendil-works/pi-coding-agent/dist/bun/restore-sandbox-env.js";
import pkgJsonPath from "../pkg/package.json" with { type: "file" };
import { dirname } from "node:path";
import "./utils/photon-wasm.ts";

restoreSandboxEnv();
process.env.PI_PACKAGE_DIR = dirname(pkgJsonPath as unknown as string);
process.env.PI_SKIP_VERSION_CHECK = "1";
process.env.PI_TELEMETRY = "0";
