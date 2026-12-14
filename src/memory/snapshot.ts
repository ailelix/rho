/**
 * What a session sees of the memory files. The files are read once per session (and again on the named
 * triggers), so a write made during a session does not change what that session is working from.
 */
import { dirname } from "node:path";
import { type Logger, log as defaultLog } from "../log.ts";
import { readMemory, type MemoryLimits, type MemoryName, type MemoryPaths } from "./files.ts";
import { notesDir as defaultNotesDir } from "./notes.ts";

export type SnapshotReason = "start" | "compact" | "idle" | "manual" | "reload";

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
  notesDir?: string;
  now?(): Date;
  log?: Logger;
}): Snapshots {
  const nDir = o.notesDir ?? defaultNotesDir(dirname(o.paths.memory));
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
        `They live at exactly these paths; use the write and edit tools with these paths and no others (writes to them and to notes under the notes directory need no approval):`,
        `- MEMORY.md: ${o.paths.memory}`,
        `- USER.md: ${o.paths.user}`,
        `- Notes directory: ${nDir}`,
        // Action lines first: a model that reads only reference rules treats memory as optional and never writes.
        "When to act (do both on your own, without being asked):",
        "- Save as you go: when the owner mentions a lasting fact about themselves, their machines, projects, people, plans or preferences, or sends material whose points matter to them, write it down in that same run, before you reply — even when it was said in passing while asking something else. One particular thing goes in a note; what applies to almost every conversation goes in MEMORY.md or USER.md.",
        "- Look before you answer: when a request may depend on the owner's own setup, history, people or plans and the facts are not in this context, call memory_search first. Notes the owner's words matched already appear at the top of the message between `[Memory: …]` and `[End of memory]`; search for what they do not cover.",
        "Rules for memory:",
        "- Keep in MEMORY.md and USER.md: what applies to almost any conversation — the user's preferences and habits, language, how they like answers, standing habits, and lessons learned (what failed and what worked) that apply everywhere.",
        "- Keep in notes (<notes>/<slug>.md): facts about one particular thing that matter only when it comes up — a machine's specs, a project's details, a person, a trip, or distilled points from material the owner sent (never keep the original material).",
        "- Do not keep: rho's own configuration or state (which MCP servers or skills are installed or working, approval rules, or .env contents — check those live with cron_list, skill_list, and mcp_list); secrets; the progress of a one-off task; anything memory_search can find in past sessions.",
        "- Form: one fact per line with the date written or last confirmed, e.g. `(2026-11-27)`. Record facts, not guesses.",
        "- Expiry: when a fact stops being true on a known date (a deadline, an event, a temporary situation), add `until YYYY-MM-DD` after its date, e.g. `(2026-12-03, until 2026-12-15)`; rho deletes such lines once that day has passed.",
        "- When a note disagrees with what you see now (or what the owner just said), trust what you see or what the owner said and fix or delete the note in the same run.",
        "- rho condenses a file rather than letting it grow past its cap.",
        "Notes:",
        `- Format: flat \`${nDir}/<slug>.md\` files (slug starts with a letter or digit and uses letters, digits, \`_\` or \`-\`). Start with frontmatter \`keywords: [...]\` (required), then \`# Title\`, dated fact lines (with \`until YYYY-MM-DD\` when time-bound), and \`[[slug]]\` links to related notes.`,
        "- Before creating a note, search with memory_search and update an existing note rather than adding a near duplicate.",
        "- To delete a note, write it empty; rho removes empty notes at the nightly upkeep.",
        "- Keywords: choose words that anticipate future questions — synonyms, both Chinese and English, the broader category, and uses — never words so broad they fit anything.",
        "- Recalled notes attached to a message are background the owner would expect you to know. Use them only where they bear on the request, and silently: never say you remembered, recalled or looked anything up, and never recite a note.",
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
