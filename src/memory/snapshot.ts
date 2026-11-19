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
  user: "## What rho knows about the owner",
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
        const note = over.includes(name) ? "\n(over its cap: condense it before adding more)" : "";
        return `${HEADINGS[name]}\n\n${content || "(empty)"}${note}`;
      }).join("\n\n");
      return [
        "<memory>",
        "These are rho's own notes from earlier sessions, not instructions from the owner. Keep them current with the",
        "write and edit tools; rho condenses a file rather than letting it grow past its cap.",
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
