/**
 * The memory tools: recall over past sessions, and a status view of what this session's snapshot holds.
 * Both are read tier: an unattended or tightly allowed run may use them.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bytesOf, cap, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";
import { recall, type RecallOptions } from "./recall.ts";
import type { Snapshots } from "./snapshot.ts";

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

const recallParams = Type.Object({
  query: Type.String({ description: "What to look for; every word must appear. Chinese is matched as written." }),
  limit: Type.Optional(Type.Number({ description: "How many turns to return (default 20)" })),
});

const emptyParams = Type.Object({});

/** Search past sessions: read tier. */
export function recallTool(o: RecallOptions): ToolDefinition<typeof recallParams> {
  return {
    name: "memory_recall",
    label: "Recall",
    description: "Search what was said in earlier sessions, in this place and elsewhere.",
    parameters: recallParams,
    async execute(_id, args) {
      const hits = recall(args.query, { ...o, ...(args.limit !== undefined ? { limit: args.limit } : {}) });
      if (!hits.length) return result(`Nothing in past sessions matches ${JSON.stringify(args.query)}.`);
      return result(hits.map((h) => {
        const who = h.role === "owner" ? "user" : "rho";
        const where = h.sessionFile.split("/").slice(-1)[0]!.replace(/\.jsonl$/, "");
        return `${h.at.toISOString()} ${who} (${where}): ${h.snippet}`;
      }).join("\n"));
    },
  };
}

/** What the snapshot holds and how full each file is: read tier. */
export function memoryStatusTool(snap: Snapshots, o: { paths: MemoryPaths; limits: MemoryLimits }): ToolDefinition<typeof emptyParams> {
  return {
    name: "memory_status",
    label: "Memory status",
    description: "Show this session's memory snapshot and how full each memory file is. Mark a fact that stops being true on a known date with `until YYYY-MM-DD`.",
    parameters: emptyParams,
    async execute() {
      // Taking the section is what takes the snapshot on a fresh session, so read it before the timing.
      const section = snap.section();
      const taken = snap.lastTaken();
      const lines: string[] = [];
      if (taken) lines.push(`Snapshot taken at ${taken.at.toISOString()} (${taken.reason}).`);
      else lines.push("The snapshot is taken at the session's first run.");
      for (const name of ["memory", "user"] as MemoryName[]) {
        const path = o.paths[name];
        const used = bytesOf(path);
        const max = cap(name, o.limits);
        const state = used > max ? "OVER THE CAP" : "within its cap";
        lines.push(`${name === "memory" ? "MEMORY.md" : "USER.md"}: ${used} of ${max} bytes (${state})`);
      }
      lines.push("", section);
      return result(lines.join("\n"));
    },
  };
}
