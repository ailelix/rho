export type MemoryItem =
  | { kind: "file"; name: "memory" | "user" | "soul" }
  | { kind: "note"; slug: string };

export function coreFiles(memoryEnabled: boolean): ("memory" | "user" | "soul")[] {
  return memoryEnabled ? ["memory", "user", "soul"] : ["soul"];
}

export function capPercent(bytes: number, max: number): number {
  return max <= 0 ? 0 : Math.round((bytes / max) * 100);
}

export function appliedNotice(applied: number): {
  key: "app.memory.savedApplied" | "app.memory.savedNoSessions";
  params: { n: number };
} {
  return { key: applied === 0 ? "app.memory.savedNoSessions" : "app.memory.savedApplied", params: { n: applied } };
}

export function sameItem(a: MemoryItem | null, b: MemoryItem | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.kind !== b.kind) return false;
  if (a.kind === "file") return b.kind === "file" && a.name === b.name;
  return b.kind === "note" && a.slug === b.slug;
}
