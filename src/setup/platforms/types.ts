import type { Prompts } from "../../models/login.ts";

export interface PlatformSetupContext {
  env: Record<string, string | undefined>;
  prompts: Prompts;
  interactive: boolean;
  dataDir: string;
  need<T>(v: T | undefined): T;
  q(ask: () => Promise<string | undefined>, fallback?: string): Promise<string | undefined>;
}

export interface PlatformSetupResult {
  /** Fields to write under `[platforms.<name>]`, or undefined if incomplete. */
  config?: Record<string, unknown>;
  /** Secrets to merge into `.env`. */
  secrets: Record<string, string>;
}

export interface PlatformSetupModule {
  readonly name: string;
  readonly label: string;
  readonly hint?: string;
  /** Returns token env var names required by this platform table when enabled. */
  tokenEnvNames(table: Record<string, unknown>): string[];
  ask(current: Record<string, unknown>, ctx: PlatformSetupContext): Promise<PlatformSetupResult>;
}
