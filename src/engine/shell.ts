/**
 * The agent's shell: pi's bash tool, built with a spawn hook that removes secrets from the child's environment.
 * pi itself reads provider keys from process.env, so they stay there; only the shell the agent drives loses them.
 */
import { createBashToolDefinition, type BashToolOptions, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RhoConfig } from "../config/load.ts";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { providerKeyEnvNames } from "../models/runtime.ts";

/**
 * The variable names the agent's shell must not see: everything `.env` defines, every provider's
 * `api_key_env`, the variable pi uses for each provider authenticated through the environment, and the
 * Discord token's variable.
 */
export function hiddenEnvNames(cfg: Pick<RhoConfig, "dotenvNames" | "providers" | "discord">, runtime: ModelRuntime): string[] {
  const names = new Set<string>(cfg.dotenvNames);
  for (const p of Object.values(cfg.providers)) if (p.apiKeyEnv) names.add(p.apiKeyEnv);
  if (cfg.discord) names.add(cfg.discord.tokenEnv);
  for (const n of providerKeyEnvNames(runtime)) names.add(n);
  return [...names];
}

/** The names to hide, or a function read at each spawn (a secret installed mid-session must not leak). */
export type HiddenEnv = readonly string[] | (() => readonly string[]);

/** pi's bash tool with `hidden` removed from every command's environment. */
export function agentBashTool(cwd: string, hidden: HiddenEnv, options: BashToolOptions = {}): ToolDefinition {
  return createBashToolDefinition(cwd, {
    ...options,
    spawnHook: (ctx) => {
      const env = { ...ctx.env };
      for (const name of typeof hidden === "function" ? hidden() : hidden) delete env[name];
      const next = { ...ctx, env };
      return options.spawnHook ? options.spawnHook(next) : next;
    },
  }) as unknown as ToolDefinition;
}
