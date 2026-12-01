/**
 * The `rho setup` command, with its terminal, prompts and runtime handed in so a test can drive it. The command
 * builds the same model runtime serve does (models.json for the config's providers, then pi's runtime over
 * `<data_dir>/agent`), so the wizard's provider, login and model step has something to talk to.
 */
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { ConfigError, loadDotenv } from "../config/load.ts";
import { defaultConfigPath, readConfigText } from "../config/write.ts";
import type { Prompts } from "../models/login.ts";
import { createModelRuntime, writeModelsJson } from "../models/runtime.ts";
import { currentConfig, isSetupSection, SETUP_SECTIONS, setup, type SetupSection } from "./wizard.ts";

/** The runtime for the config the wizard is about to write, or for the default data dir when there is none yet. */
export async function setupRuntime(env: Record<string, string | undefined>, execPath: string): Promise<ModelRuntime> {
  const configFile = defaultConfigPath(env, execPath);
  // pi reads a provider's key from the environment, so the .env beside the config counts for "configured".
  loadDotenv(join(dirname(configFile), ".env"), env);
  const { cfg } = currentConfig(readConfigText(configFile), env, configFile);
  const agentDir = join(cfg.paths.dataDir, "agent");
  mkdirSync(agentDir, { recursive: true });
  await writeModelsJson(agentDir, cfg.providers, cfg.models);
  return createModelRuntime(agentDir);
}

export interface SetupCommandDeps {
  yes: boolean;
  section?: string;
  env: Record<string, string | undefined>;
  isTty: boolean;
  prompts: Prompts;
  stderr(line: string): void;
  execPath?: string;
  /** Builds the runtime; tests pass a fake. */
  makeRuntime?: (env: Record<string, string | undefined>, execPath: string) => Promise<ModelRuntime>;
}

/** The exit code of `rho setup`. */
export async function setupCommand(d: SetupCommandDeps): Promise<number> {
  let section: SetupSection | undefined;
  if (d.section !== undefined) {
    if (!isSetupSection(d.section)) {
      d.stderr(`rho: unknown setup section "${d.section}"; valid sections: ${SETUP_SECTIONS.join(", ")}`);
      return 1;
    }
    section = d.section;
  }
  if (!d.yes && !d.isTty) {
    d.stderr("rho: setup needs a terminal; use --yes to take the defaults");
    return 1;
  }
  const execPath = d.execPath ?? process.execPath;
  const needsRuntime = !d.yes && (section === undefined || section === "provider");
  try {
    const runtime = needsRuntime ? await (d.makeRuntime ?? setupRuntime)(d.env, execPath) : undefined;
    return await setup(
      { env: d.env, prompts: d.prompts, stderr: d.stderr, execPath, ...(runtime ? { runtime } : {}) },
      { interactive: !d.yes, ...(section ? { section } : {}) },
    );
  } catch (e) {
    if (e instanceof ConfigError) {
      d.stderr(`rho: ${e.message}`);
      return 1;
    }
    throw e;
  }
}
