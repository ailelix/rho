/**
 * Rho's MCP configuration loader: reads `<agentDir>/mcp.json` (never project configs),
 * validates entries against `@earendil-works/pi-mcp`, and defaults omitted `exposure` to `"deferred"`
 * in memory without rewriting `mcp.json`.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mcpNamespace, validateMcpServerConfig } from "@earendil-works/pi-mcp";
import type { LoadedMcpConfig, McpExposure, McpServerConfig, McpServerEntry } from "@earendil-works/pi-coding-agent";

const EXPOSURES: readonly McpExposure[] = ["codemode", "deferred", "direct", "hidden"];
const EXPOSURE_ALIASES: Record<string, string> = { "codemode-deferred": "codemode" };
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isExposure = (v: unknown): v is McpExposure => typeof v === "string" && (EXPOSURES as readonly string[]).includes(v);
const stripBom = (text: string): string => (text.startsWith("\uFEFF") ? text.slice(1) : text);

function checkCimdCallback(callbackUrl: string | undefined): string | undefined {
  if (callbackUrl === undefined) return undefined;
  try {
    const url = new URL(callbackUrl);
    if (url.hostname !== "[::1]" && url.pathname === "/callback") return undefined;
  } catch { /* fall through */ }
  return 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';
}

function resolveAliases(raw: Record<string, unknown>): Record<string, unknown> {
  const { exposure, toolExposure } = raw;
  const copy = { ...raw };
  if (typeof exposure === "string" && exposure in EXPOSURE_ALIASES) copy.exposure = EXPOSURE_ALIASES[exposure];
  if (isRecord(toolExposure)) {
    copy.toolExposure = Object.fromEntries(
      Object.entries(toolExposure).map(([k, v]) => [k, typeof v === "string" ? (EXPOSURE_ALIASES[v] ?? v) : v]),
    );
  }
  return copy;
}

function checkExposures(entry: Record<string, unknown>): string | undefined {
  const list = EXPOSURES.map((v) => `"${v}"`).join(", ");
  if (entry.exposure !== undefined && !isExposure(entry.exposure)) return `exposure must be one of ${list}`;
  if (entry.toolExposure !== undefined) {
    if (!isRecord(entry.toolExposure)) return "toolExposure must map tool names to exposures";
    for (const [tool, value] of Object.entries(entry.toolExposure)) {
      if (!isExposure(value)) return `toolExposure "${tool}" must be one of ${list}`;
    }
  }
  return undefined;
}

function checkAuth(auth: unknown, url: string): string | undefined {
  if (auth === undefined) return undefined;
  if (!isRecord(auth) || typeof auth.provider !== "string" || !auth.provider) return "auth.provider must be a provider name";
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
  }
  return undefined;
}

function validateEntry(name: string, raw: unknown): McpServerConfig | string {
  const prepared = isRecord(raw) ? resolveAliases(raw) : raw;
  const res = validateMcpServerConfig(name, prepared, { checkMetadataDocumentCallback: checkCimdCallback });
  if (res.kind === "invalid") return res.error;
  const cfg = res.config as Record<string, unknown>;
  const err = checkExposures(cfg) ?? (res.kind === "http" ? checkAuth(cfg.auth, res.config.url) : undefined);
  if (err) return `server "${name}": ${err}`;
  return {
    ...(res.config as McpServerConfig),
    ...((res.config as McpServerConfig).exposure === undefined ? { exposure: "deferred" as const } : {}),
  };
}

/** Loads global `<agentDir>/mcp.json`, validating each entry and defaulting omitted `exposure` to `"deferred"`. */
export function loadRhoMcpConfig(agentDir: string): LoadedMcpConfig {
  const path = join(agentDir, "mcp.json");
  const errors: string[] = [];
  if (!existsSync(path)) return { servers: [], errors };

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(readFileSync(path, "utf8")));
  } catch (e) {
    return { servers: [], errors: [`${path}: ${e instanceof Error ? e.message : String(e)}`] };
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    return { servers: [], errors: [`${path}: expected an object with an "mcpServers" object`] };
  }

  let autoEnableCodemode: boolean | undefined;
  if (typeof parsed.autoEnableCodemode === "boolean") autoEnableCodemode = parsed.autoEnableCodemode;
  else if (parsed.autoEnableCodemode !== undefined) errors.push(`${path}: autoEnableCodemode must be a boolean`);

  const servers = new Map<string, McpServerEntry>();
  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    const config = validateEntry(name, value);
    if (typeof config === "string") {
      errors.push(`${path}: ${config}`);
      continue;
    }
    const clash = [...servers.keys()].find((other) => other !== name && mcpNamespace(other) === mcpNamespace(name));
    if (clash) {
      errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
      continue;
    }
    servers.set(name, { name, config, source: path, scope: "global" });
  }

  return {
    servers: [...servers.values()],
    ...(autoEnableCodemode === undefined ? {} : { autoEnableCodemode }),
    errors,
  };
}
