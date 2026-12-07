/**
 * The memory tools: search over linked notes and past sessions, and a status view of what this session's snapshot holds.
 * Both are read tier: an unattended or tightly allowed run may use them.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { bytesOf, cap, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";
import { noteRelationsLine, searchNotes, type NoteIndex } from "./notes.ts";
import { recall, type RecallOptions } from "./recall.ts";
import type { Snapshots } from "./snapshot.ts";

const result = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], details: undefined, ...(isError ? { isError } : {}) });

const searchParams = Type.Object({
  query: Type.String({ description: "What to look for; every whitespace-separated term must appear. Chinese is matched as written." }),
  limit: Type.Optional(Type.Number({ description: "Max hits per section (default 10 for notes, 20 for past sessions)" })),
});

const emptyParams = Type.Object({});

/** Search linked memory notes and (optionally) past sessions: read tier. */
export function memorySearchTool(o: { index: NoteIndex; sessions?: RecallOptions }): ToolDefinition<typeof searchParams> {
  return {
    name: "memory_search",
    label: "Memory search",
    description:
      "Search what you know about the owner: memory notes (their machines, projects, people, plans, preferences, and material they sent) and past conversations. Call it before answering whenever the request may depend on something the owner told you earlier that is not in this context, and before creating a note, so you update an existing one instead.",
    parameters: searchParams,
    async execute(_id, args) {
      const terms = args.query.toLowerCase().split(/\s+/).filter(Boolean);
      if (terms.length === 0) {
        return result(`Nothing in notes or past sessions matches ${JSON.stringify(args.query)}.`);
      }
      const noteHits = searchNotes(o.index, args.query, args.limit ?? 10);
      const sessionHits = o.sessions
        ? recall(args.query, { ...o.sessions, ...(args.limit !== undefined ? { limit: args.limit } : {}) })
        : [];
      if (noteHits.length === 0 && sessionHits.length === 0) {
        return result(`Nothing in notes or past sessions matches ${JSON.stringify(args.query)}.`);
      }

      const sections: string[] = [];
      if (noteHits.length > 0) {
        const blocks = noteHits.map((n) => {
          const lines = [`### ${n.slug} (${n.path})`, `keywords: ${n.keywords.join(", ")}`];
          if (n.body) lines.push(n.body);
          const rel = noteRelationsLine(o.index, n);
          if (rel) lines.push(rel);
          return lines.join("\n");
        });
        sections.push(`## Notes\n\n${blocks.join("\n\n")}`);
      }
      if (o.sessions && sessionHits.length > 0) {
        const lines = sessionHits.map((h) => {
          const who = h.role === "owner" ? "user" : "rho";
          const where = h.sessionFile.split("/").slice(-1)[0]!.replace(/\.jsonl$/, "");
          return `${h.at.toISOString()} ${who} (${where}): ${h.snippet}`;
        });
        sections.push(`## Past conversations\n\n${lines.join("\n")}`);
      }
      return result(sections.join("\n\n"));
    },
  };
}

/** What the snapshot holds, how full each file is, and how many notes exist: read tier. */
export function memoryStatusTool(
  snap: Snapshots,
  o: { paths: MemoryPaths; limits: MemoryLimits; notes?: { index: NoteIndex; dir: string; noteBytes: number } },
): ToolDefinition<typeof emptyParams> {
  return {
    name: "memory_status",
    label: "Memory status",
    description: "Show this session's memory snapshot, file sizes, and note count. Mark a fact that stops being true on a known date with `until YYYY-MM-DD`.",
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
      if (o.notes) {
        lines.push(`Notes: ${o.notes.index.all().length} in ${o.notes.dir} (each up to ${o.notes.noteBytes} bytes)`);
      }
      lines.push("", section);
      return result(lines.join("\n"));
    },
  };
}
