/**
 * The TUI as a platform on the gateway: one place, `tui:tui`, reached over `<data_dir>/rho.sock`.
 * Rendering happens in the `rho tui` process; this side only moves frames and gives the agent `send_file`.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Gateway, Outgoing, Place, Platform } from "../gateway/platform.ts";
import type { CommandRegistry } from "../gateway/commands.ts";
import type { RhoConfig } from "../config/load.ts";
import { log, type Logger } from "../log.ts";
import { sendFileTool } from "../platforms/shared/send-file.ts";
import { listenTui, type TuiServer } from "./server.ts";

/** The terminal has one place; its key carries no platform prefix, which the Router adds. */
export const TUI_PLACE: Place = { platform: "tui", key: "tui", title: "tui" };

export interface TuiPlatformOptions {
  /** `<data_dir>/rho.sock`. */
  path: string;
  runs: RhoConfig["runs"];
  commands: CommandRegistry;
  /** The workspace, for `send_file`. */
  workspace: string;
  /** `[approval] timeout_seconds` in ms: an unanswered secret ask resolves undefined after it. */
  secretTimeoutMs?: number | (() => number);
  log?: Logger;
}

export class TuiPlatform implements Platform {
  readonly name = "tui";
  private server: TuiServer | undefined;

  constructor(private readonly o: TuiPlatformOptions) {}

  async start(gateway: Gateway): Promise<void> {
    this.server = await listenTui({
      path: this.o.path,
      gateway,
      place: TUI_PLACE,
      ...(this.o.secretTimeoutMs !== undefined ? { secretTimeoutMs: this.o.secretTimeoutMs } : {}),
      ...(this.o.log ? { log: this.o.log } : {}),
    });
    (this.o.log ?? log).info(`tui socket at ${this.o.path}`, "tui");
  }

  async stop(): Promise<void> {
    await this.server?.close();
    this.server = undefined;
  }

  /** Only `send_file`, exactly as Discord offers it; a terminal is told the path, it cannot be handed a file. */
  messageTools(_place: Place, out: Outgoing): ToolDefinition[] {
    return [sendFileTool(this.o.workspace, out)];
  }

  /** For `serve`: whether a `rho tui` is connected. */
  connected(): boolean {
    return this.server?.connected() === true;
  }

  /** Cron output for the terminal: a reply frame to whoever is connected, held for the next client otherwise. */
  async post(_place: string, text: string): Promise<string[]> {
    return this.server?.post(text) ?? [];
  }

  /** The terminal's one place; frames are held while no `rho tui` is connected. */
  outgoing(placeId: string): Outgoing | undefined {
    return placeId === "tui:tui" ? this.server?.outgoing() : undefined;
  }
}

