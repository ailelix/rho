import "./preamble.ts";
import "../node_modules/@earendil-works/pi-coding-agent/dist/bun/runtime-setup.js";
import { Command, Option } from "@commander-js/extra-typings";
import tab from "@bomb.sh/tab/commander";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "./serve.ts";

// Read the embedded pkg/package.json via PI_PACKAGE_DIR (set by the preamble); a JSON import would collide with the preamble's file import.
const pkg = JSON.parse(readFileSync(join(process.env.PI_PACKAGE_DIR!, "package.json"), "utf8")) as { version: string };

export function buildProgram(): Command {
  const program = new Command().name("rho").version(pkg.version);

  program
    .command("serve")
    .description("run the rho gateway")
    .addHelpText("after", "\nConfig: $RHO_CONFIG when set; otherwise the first config.toml found next to the rho executable or in $XDG_CONFIG_HOME/rho (default ~/.config/rho). Secrets are read from the .env beside it.")
    .addOption(new Option("--log-level <level>", "log level").choices(["debug", "info", "warn", "error"]).default("info"))
    .action(async (opts) => {
      await serve({ logLevel: opts.logLevel });
    });

  tab(program as any, { completionCommandName: "completion" } as any);
  return program as unknown as Command;
}

if (import.meta.main) {
  await buildProgram().parseAsync();
}
