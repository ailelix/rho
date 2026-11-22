import "./preamble.ts";
import "../node_modules/@earendil-works/pi-coding-agent/dist/bun/runtime-setup.js";
import { Command, Option } from "@commander-js/extra-typings";
import tab from "@bomb.sh/tab/commander";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serve } from "./serve.ts";

// Read the embedded pkg/package.json via PI_PACKAGE_DIR (set by the preamble); a JSON import would collide with the preamble's file import.
const pkg = JSON.parse(readFileSync(join(process.env.PI_PACKAGE_DIR!, "package.json"), "utf8")) as { version: string };

/**
 * The commands the terminal's dropdown shows: the registry the socket's gateway owns, plus /cron when the
 * config has cron on. The serve behind the socket owns /cron's wiring; here it is only a hint, so a config
 * rho cannot read keeps the terminal (which runs no cron of its own) rather than failing.
 */
export async function tuiCommandInfos(env: Record<string, string | undefined> = process.env): Promise<{ name: string; description: string; usage: string }[]> {
  const { CommandRegistry, approvalCommands, helpCommand, v1Commands } = await import("./gateway/commands.ts");
  const { sessionCommands } = await import("./gateway/session-commands.ts");
  const { loadConfig, findConfigFile } = await import("./config/load.ts");
  const registry = new CommandRegistry();
  for (const c of [...v1Commands(), ...approvalCommands(), ...sessionCommands()]) registry.register(c);
  let cronOn = true;
  try {
    cronOn = loadConfig(findConfigFile(env, process.execPath), env).cron.enabled;
  } catch { /* rho tui reports an unreadable config with its own message */ }
  if (cronOn) registry.register({ name: "cron", aliases: [], usage: "[add <when> <text> | pause <id> | resume <id> | delete <id>]", description: "List or change cron entries", run: async () => "No cron entries." });
  registry.register(helpCommand(registry));
  return registry.list().map(({ name, description, usage }) => ({ name, description, usage }));
}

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
    .description("set up rho: provider, models, Discord, time zone, approval, MCP")
    .addHelpText("after", "\nWrites config.toml, .env and agent/mcp.json only; it writes nothing when cancelled, and it needs a terminal unless --yes. It keeps every setting but not comments. A hand-edited config is equally valid.")
    .addOption(new Option("--yes", "take every default and write without asking"))
    .action(async (opts) => {
      // clack prints to the terminal, so it is loaded only here, like the TUI's screen.
      const [{ setupCommand }, { clackPrompts }] = await Promise.all([import("./setup/command.ts"), import("./setup/clack.ts")]);
      const code = await setupCommand({
        yes: opts.yes === true,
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
      const [{ runTui }, { runApp }, commands] = await Promise.all([
        import("./tui/run.ts"), import("./tui/screen/app.ts"), tuiCommandInfos(),
      ]);
      try {
        await runTui({
          logLevel: opts.logLevel,
          commands,
          render: (view, frames) => runApp({ view, frames }),
        });
      } catch (e) {
        // A config or startup problem in rho tui prints one line, like serve does.
        process.stderr.write(`rho: ${e instanceof Error ? e.message : String(e)}\n`);
        process.exit(1);
      }
    });

  tab(program as any, { completionCommandName: "completion" } as any);
  return program as unknown as Command;
}

if (import.meta.main) {
  await buildProgram().parseAsync();
}
