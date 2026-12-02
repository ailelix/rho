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
// approval relies on these: nested codemode calls reach tool_call, a block stops the runner, and a block becomes the tool's error result.
check("agent-session.js routes nested calls through _beforeToolCall with the parent id", has("dist/core/agent-session.js", "beforeToolCall: (context) => this._beforeToolCall(context, parentId)"));
check("extensions/runner.js stops tool_call at the first block", has("dist/core/extensions/runner.js", "if (result.block) {"));
const agentLoop = join(root, "..", "pi-agent-core", "dist", "agent-loop.js");
check("pi-agent-core agent-loop.js turns a block reason into an error tool result", existsSync(agentLoop) && readFileSync(agentLoop, "utf8").includes("createErrorToolResult(beforeResult.reason"));
// The agent's shell and the workspace's pi resources rest on these: a custom tool named bash replaces the built-in one,
// the bash tool applies spawnHook to the child's env, and an untrusted project loads no project resources.
check("agent-session.js lets a custom tool replace a built-in by name", has("dist/core/agent-session.js", "definitionRegistry.set(tool.definition.name, {"));
check("tools/bash.js applies spawnHook to the spawn context", has("dist/core/tools/bash.js", "return spawnHook ? spawnHook(baseContext) : baseContext;"));
check("resource-loader.js gates project resources on isProjectTrusted()", has("dist/core/resource-loader.js", "this.settingsManager.isProjectTrusted()"));
check("package-manager.js skips project-scope resources when the project is untrusted", has("dist/core/package-manager.js", 'scope === "project" && !this.settingsManager.isProjectTrusted()'));
// A vetting session runs on the `tools` allowlist (createAgentSession) with its own tools replacing read, ls, grep and find by name.
check("sdk.js turns the `tools` option into the session's allowlist", has("dist/core/sdk.js", ': (options.tools ?? (options.noTools === "all" ? [] : undefined));'));
check("agent-session.js enforces the allowlist with createToolNameMatcher(config.allowedToolNames)", has("dist/core/agent-session.js", "this._allowedTools = createToolNameMatcher(config.allowedToolNames);"));
let version = "";
try { version = JSON.parse(read("package.json")).version; } catch {}
check(`pi-coding-agent version is 1.5.2 (found ${version || "none"})`, version === "1.5.2");
const tuiEditor = join(root, "..", "pi-tui", "dist", "components", "editor.js");
check("pi-tui Editor exposes tryTriggerAutocomplete", existsSync(tuiEditor) && readFileSync(tuiEditor, "utf8").includes("tryTriggerAutocomplete("));
const tuiAlt = join(root, "..", "pi-tui", "dist", "tui-alt-screen.js");
check("pi-tui TuiAltScreen supports preserveScreen stop and OSC 133 prompt navigation",
  existsSync(tuiAlt) && readFileSync(tuiAlt, "utf8").includes("options.preserveScreen") && readFileSync(tuiAlt, "utf8").includes("OSC133_PROMPT_START"),
);
const tuiIndex = join(root, "..", "pi-tui", "dist", "index.js");
check("pi-tui exports TuiAltScreen, VStack, and ScrollView",
  existsSync(tuiIndex)
  && readFileSync(tuiIndex, "utf8").includes("TuiAltScreen")
  && readFileSync(tuiIndex, "utf8").includes("VStack")
  && readFileSync(tuiIndex, "utf8").includes("ScrollView"),
);
const tuiKb = join(root, "..", "pi-tui", "dist", "keybindings.js");
check("pi-tui defines tui.altScreen.search, previousPrompt, and nextPrompt keybindings",
  existsSync(tuiKb)
  && readFileSync(tuiKb, "utf8").includes('"tui.altScreen.search"')
  && readFileSync(tuiKb, "utf8").includes('"tui.altScreen.previousPrompt"')
  && readFileSync(tuiKb, "utf8").includes('"tui.altScreen.nextPrompt"'),
);
// resolveToolPath mirrors pi's resolveToCwd (file:// URLs, @ prefix, Unicode spaces).
check("tools/path-utils.js resolveToCwd normalizes Unicode spaces and strips @",
  has("dist/core/tools/path-utils.js", "resolvePath(filePath, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true })"),
);
check("utils/paths.js normalizePath decodes file:// URLs and Unicode spaces",
  has("dist/utils/paths.js", "UNICODE_SPACES = /[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g")
  && has("dist/utils/paths.js", "return fileURLToPath(normalized);"),
);
const pathUtilsUrl = new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js", import.meta.url).href;
const { resolveToCwd } = await import(pathUtilsUrl) as { resolveToCwd: (p: string, cwd: string) => string };
check("pi resolveToCwd resolves file:// URLs, @ prefix, and Unicode spaces as rho assumes",
  resolveToCwd("file:///tmp/rho-check/.env", "/w") === "/tmp/rho-check/.env"
  && resolveToCwd("@file:///tmp/rho-check/.env", "/w") === "/tmp/rho-check/.env"
  && resolveToCwd("a\u00A0b\u202Fc", "/w") === "/w/a b c",
);

const piAiCompat = join(root, "..", "pi-ai", "dist", "compat.d.ts");
const piAiEnv = join(root, "..", "pi-ai", "dist", "env-api-keys.js");
check("pi-ai compat exports findEnvKeys",
  existsSync(piAiCompat) && readFileSync(piAiCompat, "utf8").includes("env-api-keys")
  && existsSync(piAiEnv) && readFileSync(piAiEnv, "utf8").includes("export function findEnvKeys("),
);

process.exit(failed ? 1 : 0);
