/**
 * Turning a gate's output into items, and recognising the ones already seen. An item is the unit triage
 * judges and history stores; a dedup hash is over the whole item text, so a changed item is a new one.
 */
import { createHash } from "node:crypto";
import type { CronGate } from "../store.ts";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * An MCP result is often a JSON list: an array is its elements, and an object with exactly one array field
 * is that field's elements. Anything else is opaque and stays one item. A script's lines are its items.
 */
export function splitItems(output: string, gateType: CronGate["type"]): string[] {
  if (!output.trim()) return [];
  if (gateType === "script") return unique(output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  const text = output.trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [text];
  }
  if (Array.isArray(parsed)) return unique(parsed.map((v) => JSON.stringify(v)));
  if (isRecord(parsed)) {
    const arrays = Object.values(parsed).filter(Array.isArray);
    if (arrays.length === 1) return unique(arrays[0]!.map((v) => JSON.stringify(v)));
  }
  return [text];
}

/** The same item twice in one output is one item; the first occurrence keeps its place. */
function unique(items: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function itemHash(item: string): string {
  return createHash("sha256").update(item, "utf8").digest("hex");
}

/** New items in gate order, with their hashes, capped at `max`. Duplicates within the output collapse. */
export function newItems(items: readonly string[], isSeen: (hash: string) => boolean, max: number): { item: string; hash: string }[] {
  const out: { item: string; hash: string }[] = [];
  const here = new Set<string>();
  for (const item of items) {
    const hash = itemHash(item);
    if (here.has(hash) || isSeen(hash)) continue;
    here.add(hash);
    out.push({ item, hash });
    if (out.length >= max) break;
  }
  return out;
}
