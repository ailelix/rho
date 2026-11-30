/**
 * The model lists rho fetched from custom providers' `/models`, kept next to models.json so a fetched model stays
 * usable across restarts. Only `writeModelsJson` reads it into pi; the catalog writes it.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DISCOVERED_FILE = "discovered-models.json";

export interface DiscoveredModel {
  id: string;
  name?: string;
  contextWindow?: number;
  vision?: boolean;
}

export type DiscoveredLists = Record<string, { fetchedAt: number; models: DiscoveredModel[] }>;

function isModel(v: unknown): v is DiscoveredModel {
  return !!v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string";
}

/** The stored lists; a missing or malformed file is no lists. */
export function readDiscovered(agentDir: string): DiscoveredLists {
  try {
    const raw = JSON.parse(readFileSync(join(agentDir, DISCOVERED_FILE), "utf8")) as unknown;
    if (!raw || typeof raw !== "object") return {};
    const out: DiscoveredLists = {};
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
      const e = v as { fetchedAt?: unknown; models?: unknown };
      if (!e || typeof e.fetchedAt !== "number" || !Array.isArray(e.models)) continue;
      out[id] = { fetchedAt: e.fetchedAt, models: e.models.filter(isModel) };
    }
    return out;
  } catch {
    return {};
  }
}

export function writeDiscovered(agentDir: string, lists: DiscoveredLists): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, DISCOVERED_FILE), `${JSON.stringify(lists, null, 2)}\n`);
}
