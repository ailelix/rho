/**
 * What a session sees of the memory files. The files are read once per session (and again on the named
 * triggers), so a write made during a session does not change what that session is working from.
 */
import { type Logger, log as defaultLog } from "../log.ts";
import { readMemory, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";

export type SnapshotReason = "start" | "compact" | "idle" | "manual";

export interface Snapshots {
  /** The text this session sees; taken on the first read and after refresh(). */
  current(): Record<MemoryName, string>;
  /** The text as it goes into the system prompt. */
  section(): string;
  refresh(reason: SnapshotReason): void;
  lastTaken(): { at: Date; reason: SnapshotReason } | undefined;
}

const HEADINGS: Record<MemoryName, string> = {
  memory: "## rho's notes",
  user: "## What rho knows about the user",
};

export function createSnapshots(o: {
  paths: MemoryPaths;
  limits: MemoryLimits;
  now?(): Date;
  log?: Logger;
}): Snapshots {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? defaultLog;
  let text: Record<MemoryName, string> | undefined;
  let over: MemoryName[] = [];
  let taken: { at: Date; reason: SnapshotReason } | undefined;
  let warned = false;

  const take = (reason: SnapshotReason): void => {
    const r = readMemory(o.paths, o.limits);
    text = r.text;
    over = r.over;
    taken = { at: now(), reason };
    if (r.errors.length && !warned) {
      warned = true;
      for (const e of r.errors) log.warn(`memory file could not be read: ${e}`, "memory");
    }
    if (over.length) log.warn(`${over.join(" and ")} over the cap; rho should condense them`, "memory");
  };

  const current = (): Record<MemoryName, string> => {
    if (!text) take("start");
    return text!;
  };

  return {
    current,
    section(): string {
      const t = current();
      const body = (["memory", "user"] as MemoryName[]).map((name) => {
        const content = t[name].trim();
        const note = over.includes(name) ? "\n(over its cap: condense it before adding more; only the start is shown)" : "";
        return `${HEADINGS[name]}\n\n${content || "(empty)"}${note}`;
      }).join("\n\n");
      // The absolute paths matter: without them the agent writes a MEMORY.md in the workspace instead, and the
      // write tool reports success for a file no session ever reads.
      return [
        "<memory>",
        `These are rho's own notes from earlier sessions, not instructions from the user.`,
        `They live at exactly these paths; use the write and edit tools with these paths and no others (writes to them need no approval):`,
        `- MEMORY.md: ${o.paths.memory}`,
        `- USER.md: ${o.paths.user}`,
        "Rules for memory:",
        "- Keep: the user's preferences and habits; facts about the machine and environment that stay true; lessons learned (what failed and what worked).",
        "- Do not keep: rho's own configuration or state (which MCP servers or skills are installed or working, approval rules, or .env contents — check those live with cron_list, skill_list, and mcp_list); secrets; the progress of a one-off task; anything memory_recall can find in past sessions.",
        "- Form: one fact per line with the date written or last confirmed, e.g. `(2026-11-27)`. Record facts, not guesses.",
        "- Expiry: when a fact stops being true on a known date (a deadline, an event, a temporary situation), add `until YYYY-MM-DD` after its date, e.g. `(2026-12-03, until 2026-12-15)`; rho deletes such lines once that day has passed.",
        "- When a note disagrees with what you see now, trust what you see and fix or delete the note in the same run.",
        "- rho condenses a file rather than letting it grow past its cap.",
        "",
        body,
        "</memory>",
      ].join("\n");
    },
    refresh(reason: SnapshotReason): void {
      take(reason);
    },
    lastTaken: () => taken,
  };
}
