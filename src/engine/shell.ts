/**
 * The agent's shell: pi's bash tool, built with a spawn hook that removes secrets from the child's environment.
 * pi itself reads provider keys from process.env, so they stay there; only the shell the agent drives loses them.
 */
import { delimiter, resolve } from "node:path";
import { createBashToolDefinition, type BashToolOptions, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RhoConfig } from "../config/load.ts";
import { platformSecretEnvNames } from "../config/platforms.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { providerKeyEnvNames } from "../models/runtime.ts";

/**
 * Variables rho sets in its own process for pi that the agent's shell must not see. The agent-dir pair names
 * rho's agent dir, so a command could write there through `$PI_CODING_AGENT_DIR/…` without naming the path;
 * `PI_PACKAGE_DIR` would make any pi the agent runs read rho's package.json, and so rho's agent-dir variable.
 * pi reads all three only in rho's own process (setPiAgentDir, preamble.ts).
 */
export const RHO_PROCESS_ENV = ["RHO_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR", "PI_PACKAGE_DIR"] as const;

/**
 * The variable names the agent's shell must not see: everything `.env` defines, every provider's
 * `api_key_env`, the search provider's `api_key_env`, the variable pi uses for each provider
 * authenticated through the environment, every configured platform's token variables, and the variables rho sets for pi (RHO_PROCESS_ENV).
 */
export function hiddenEnvNames(
  cfg: Pick<RhoConfig, "dotenvNames" | "providers" | "platforms"> & { search?: RhoConfig["search"] },
  runtime: ModelRuntime,
): string[] {
  const names = new Set<string>([...cfg.dotenvNames, ...RHO_PROCESS_ENV, "RHO_WEB_USER", "RHO_WEB_PASSWORD"]);
  for (const p of Object.values(cfg.providers)) if (p.apiKeyEnv) names.add(p.apiKeyEnv);
  for (const n of platformSecretEnvNames(cfg.platforms)) names.add(n);
  if (cfg.search?.apiKeyEnv) names.add(cfg.search.apiKeyEnv);
  for (const n of providerKeyEnvNames(runtime)) names.add(n);
  return [...names];
}

/** The names to hide, or a function read at each spawn (a secret installed mid-session must not leak). */
export type HiddenEnv = readonly string[] | (() => readonly string[]);

/** pi's bash tool with `hidden` removed from every command's environment and `<agentDir>/bin` stripped from `$PATH`. */
export function agentBashTool(cwd: string, hidden: HiddenEnv, options: BashToolOptions = {}, agentDir?: string): ToolDefinition {
  const hiddenBin = agentDir ? resolve(agentDir, "bin") : undefined;
  return createBashToolDefinition(cwd, {
    ...options,
    spawnHook: (ctx) => {
      const env = { ...ctx.env };
      for (const name of typeof hidden === "function" ? hidden() : hidden) delete env[name];
      if (hiddenBin) {
        const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
        const cur = env[pathKey];
        if (typeof cur === "string") {
          env[pathKey] = cur.split(delimiter).filter((p) => p !== "" && resolve(p) !== hiddenBin).join(delimiter);
        }
      }
      const next = { ...ctx, env };
      return options.spawnHook ? options.spawnHook(next) : next;
    },
  }) as unknown as ToolDefinition;
}
