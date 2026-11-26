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

  program
    .command("setup")
    .argument("[section]", "section to configure: provider, platform, search, mcp")
    .description("set up rho: provider, models, platform, web search, MCP")
    .addHelpText("after", "\nSections: provider, platform, search, mcp. Esc skips the current section; Ctrl+C quits without writing. Writes config.toml, .env and agent/mcp.json only, and needs a terminal unless --yes. It keeps every setting but not comments. A hand-edited config is equally valid.")
    .addOption(new Option("--yes", "take every default and write without asking"))
    .action(async (section, opts) => {
      // clack prints to the terminal, so it is loaded only here, like the TUI's screen.
      const [{ setupCommand }, { clackPrompts }] = await Promise.all([import("./setup/command.ts"), import("./setup/clack.ts")]);
      const code = await setupCommand({
        yes: opts.yes === true,
        ...(section !== undefined ? { section } : {}),
        env: process.env,
        isTty: process.stdin.isTTY === true,
        prompts: clackPrompts(),
        stderr: (l) => process.stderr.write(`${l}\n`),
      });
      if (code !== 0) process.exit(code);
    });

  program
    .command("tui")
    .description("terminal UI (a client of a running serve)")
    .addHelpText("after", "\nConnects to a running `rho serve` over <data_dir>/rho.sock; with none running it starts a private engine for this terminal.")
    .addOption(new Option("--log-level <level>", "log level").choices(["debug", "info", "warn", "error"]).default("info"))
    .action(async (opts) => {
      // The screen is loaded here and nowhere else: serve, setup and completion never load rho-tui's code.
      const [{ runTui }, { runApp }] = await Promise.all([import("./tui/run.ts"), import("./tui/screen/app.ts")]);
      try {
        await runTui({
          logLevel: opts.logLevel,
          render: (view, frames) => runApp({ view, frames }),
        });
      } catch (e) {
        // A config or startup problem in rho tui prints one line, like serve does.
        process.stderr.write(`rho: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exit(1);
      }
    });

  program
    .command("mcp-exec", { hidden: true })
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .helpOption(false)
    .action(async () => {
      const { runMcpExec } = await import("./mcp-exec.ts");
      process.exit(await runMcpExec(process.argv.slice(3)));
    });

  tab(program as any, { completionCommandName: "completion" } as any);
  return program as unknown as Command;
}

if (import.meta.main) {
  if (process.argv[2] === "mcp-exec") {
    const { runMcpExec } = await import("./mcp-exec.ts");
    process.exit(await runMcpExec(process.argv.slice(3)));
  }
  await buildProgram().parseAsync();
}
