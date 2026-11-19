import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent");
let failed = false;
function check(name: string, ok: boolean): void {
  console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
  if (!ok) failed = true;
}
const read = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : "");
const has = (rel: string, needle: string) => read(rel).includes(needle);

for (const f of ["dist/bun/restore-sandbox-env.js", "dist/bun/runtime-setup.js", "dist/utils/image-resize-worker.js"]) {
  check(`${f} exists`, existsSync(join(root, f)));
}
check("config.js exports setEmbeddedQuickJSWasmPath", has("dist/config.js", "export function setEmbeddedQuickJSWasmPath"));
check('config.js hard-codes "./src/extensions/codemode/worker.ts"', has("dist/config.js", '"./src/extensions/codemode/worker.ts"'));
check("config.js reads process.env.PI_PACKAGE_DIR", has("dist/config.js", "process.env.PI_PACKAGE_DIR"));
check('image-resize.js hard-codes "./src/utils/image-resize-worker.ts"', has("dist/utils/image-resize.js", '"./src/utils/image-resize-worker.ts"'));
// serve sets RHO_CODING_AGENT_DIR: the name comes from this template and piConfig.name.
check("config.js names the agent-dir variable `${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`", has("dist/config.js", "`${APP_NAME.toUpperCase()}_CODING_AGENT_DIR`"));
let piConfigName = "";
try { piConfigName = JSON.parse(readFileSync(join(import.meta.dir, "..", "pkg", "package.json"), "utf8")).piConfig?.name ?? ""; } catch {}
check(`pkg/package.json piConfig.name is "rho" (found ${piConfigName || "none"})`, piConfigName === "rho");
// openAgent falls back to pi's default thinking level, which the package does not export.
check('core/defaults.js has DEFAULT_THINKING_LEVEL = "medium"', has("dist/core/defaults.js", 'export const DEFAULT_THINKING_LEVEL = "medium";'));
// closeSession mirrors pi's quit sequence.
check('agent-session-runtime.js emits session_shutdown with reason "quit" on dispose', has("dist/core/agent-session-runtime.js", 'type: "session_shutdown",\n            reason: "quit",'));
let version = "";
try { version = JSON.parse(read("package.json")).version; } catch {}
check(`pi-coding-agent version is 1.5.2 (found ${version || "none"})`, version === "1.5.2");

process.exit(failed ? 1 : 0);
